# tailnet-console (`tailnet-agent-manager`)

A Tailscale-native control plane for the machine that runs your local model. That machine is the **hub**: it can be macOS, Linux, or Windows, as long as it runs Node.js and Tailscale. The hub manages itself locally (`transport: local`), fans out over Tailscale SSH / OpenSSH + SFTP (`transport: ssh`) to other tailnet devices, exposes resumable `tmux` terminal sessions on POSIX hosts (or live PowerShell terminals on native Windows OpenSSH), and serves an MCP stdio server that talks only to the hub's HTTP/WebSocket API.

## Architecture

```text
                                     +------------------------------------------------------+
+------------------------+  HTTP /   | Local-model hub (macOS, Linux, or Windows)          |
| Browser (xterm.js +    |  WS       |   Bind: Tailscale IP ONLY (100.x.y.z:8420)           |
| File Browser)          |<--------->|   Auth: Tailscale LocalAPI (macos-tcp / unix / pipe)|
+------------------------+           |   Policy: allowedOps + allowedRoots + audit.jsonl    |
                                     +----------+-------------------------------+-----------+
+------------------------+  HTTP / WS           |                               |
| Local model + agent    |<---------------------+                               |
| on the hub             |           +----------v----------+         +---------v---------+
| -> MCP server (stdio)  |           | LocalTransport      |         | Ssh2Transport     |
+------------------------+           | (execFile, realpath,|         | (Tailscale SSH /  |
                                     |  tmux on POSIX)     |         |  OpenSSH + SFTP)  |
                                     +----------+----------+         +---------+---------+
                                                |                              |
                                                v                              v
                                     +---------------------+   +----------------------------+
                                     | This hub's files    |   | Remote tailnet devices     |
                                     | ~/models, projects  |   | Linux / Windows / macOS    |
                                     +---------------------+   +----------------------------+
```

```mermaid
flowchart LR
  Browser["Browser UI (xterm.js + Files)"] <-->|"HTTP / WS (100.x.y.z:8420)"| Backend["Hub backend"]
  Agents["Local model / agent"] <-->|"MCP stdio"| MCP["@tailnet-console/mcp"]
  MCP <-->|"HTTP / WS API"| Backend
  Backend <-->|"LocalAPI WhoIs"| Tailscale["Tailscale on this OS"]
  Backend -->|"Append-only JSONL"| Audit["audit.jsonl"]
  Backend <-->|"transport: local"| HubDisk["Hub files and exec"]
  Backend <-->|"transport: ssh"| RemoteNodes["Linux / Windows / macOS devices"]
```

### Hub, MCP, and managed nodes

- **Hub (`transport: local`):** The host running `@tailnet-console/backend` (REST/WS API and the built frontend) next to the local model. It manages itself without an SSH server, persists `devices.yaml`, `pending-devices.json`, and `audit.jsonl`, and binds strictly to its Tailscale IP (`100.64.0.0/10` / `fd7a:115c:a1e0::/48`, default port `8420`).
- **MCP server:** `@tailnet-console/mcp` is a stdio subprocess spawned by the local-model client on the hub, or on any other authorized tailnet node. It does not open SSH connections. Point `TAILNET_CONSOLE_URL` at `http://<hub-tailnet-ip>:8420`.
- **Managed nodes (`transport: ssh`):** Remote tailnet peers keyed by MagicDNS hostname, accessed over SSH + SFTP. They do not run the hub or MCP.
- **Clients:** The browser/PWA and MCP connect directly over Tailscale. The backend authenticates each caller's TCP socket via LocalAPI WhoIs, so do not put a loopback reverse proxy (such as `tailscale serve` to `127.0.0.1`) in front of the hub.

| Hub capability | macOS | Linux | Windows |
| --- | --- | --- | --- |
| LocalAPI auth | `macos-tcp` (Tailscale.app) | Unix socket | Named pipe |
| `exec`, `files-read`, `files-write` | Yes | Yes | Yes (`~/` or `/C:/Users/...`) |
| `sessions` (`tmux`) | `brew install tmux` | distro `tmux` package | Not on native Windows. Use WSL as a managed node, or omit `sessions`. |
| Keep the hub running | LaunchAgent (`deploy/launchd`) | systemd user unit, system unit, or Docker | Scheduled task at logon (`deploy/windows`) |

## Stack Decisions

**Chosen stack:** Single-language **TypeScript + Node.js (v22+/v24) npm workspaces monorepo** (`shared`, `backend`, `frontend`, `mcp`), using `ssh2`, `ws`, `yaml`, `@xterm/xterm`, Vite, and `@modelcontextprotocol/sdk`.

1. **Shared wire and security contracts:** `@tailnet-console/shared` holds the WebSocket frame types, API DTOs, path validator, `allowedOps` policy, and `validateBindAddress` used by the backend, browser UI, and MCP client. It has no Node-only imports.
2. **MCP beside the local model:** `@modelcontextprotocol/sdk` runs over stdio. The same `node packages/mcp/dist/index.js` entry works on macOS, Linux, and Windows.
3. **Local PTY without a native addon:** On macOS and Linux, `sessions` uses the system `python3` `pty.openpty()` plus a resize pipe to spawn `tmux`. That avoids `node-pty`. Native Windows has no POSIX PTY; the hub there still runs commands and reads files.
4. **Host Tailscale, not an embedded node:** WhoIs uses the Tailscale already installed on the hub (`macos-tcp`, `unix`, or `windows-pipe`) instead of a second tailnet identity.

## Setup

Install and build on the hub (any of the three operating systems):

```bash
npm install
npm run build
```

Create the config directory and copy the examples:

```bash
mkdir -p ~/.config/tailnet-console ~/.local/state/tailnet-console
cp config/devices.yaml.example ~/.config/tailnet-console/devices.yaml
cp deploy/tailnet-console.env.example ~/.config/tailnet-console/env
```

On Windows, `~` is `%USERPROFILE%` (for example `C:\Users\you\.config\tailnet-console`). Restrict the env file to the hub user (`chmod 0640` on macOS and Linux).

Edit `devices.yaml`:

- Replace example MagicDNS names with names from `tailscale status`. The hub's own entry is `transport: local`.
- Set `auth.allowedUsers` (and optionally `auth.allowedTags` / `auth.allowedNodes`). Production WhoIs mode fails closed (`403 AUTH_POLICY_EMPTY`) when every allowlist is empty unless `auth.allowAllTailnetUsers: true`.
- `~/` in a local hub's `allowedRoots` expands to that user's home, which is where local model weights usually live. On Windows you can also write `C:\Users\you\models`; the hub stores that as `/C:/Users/you/models`.
- In Tailscale ACLs, allow TCP `8420` on the hub only from admin devices.

Leave `TAILSCALE_LOCALAPI` unset. The backend picks `macos-tcp` on macOS, `unix` on Linux, and `windows-pipe` on Windows.

### macOS

```bash
brew install tmux   # required only for local sessions
./deploy/launchd/install.sh --dry-run
make launchd-install
```

The LaunchAgent starts at GUI login (not before FileVault unlock), logs to `~/Library/Logs/tailnet-console/`, and loads `~/.config/tailnet-console/env`. Set `TAILNET_CONSOLE_CAFFEINATE=1` in that env file to wrap Node with `caffeinate -i -s`. A closed MacBook lid still sleeps unless the machine is in clamshell mode or sleep is disabled with `pmset`. Uninstall with `make launchd-uninstall`.

Standalone Tailscale.app does not expose `/var/run/tailscale/tailscaled.sock`. The backend reads `/Library/Tailscale/ipnport`, reads `/Library/Tailscale/sameuserproof-<port>` in memory, and sends `Sec-Tailscale: localapi` plus HTTP Basic `:<token>`. The token is never written to env files, plists, logs, or audit records.

### Linux

Install `tmux` and `python3` from the distro if you want local sessions (`sudo apt install tmux python3`, or the equivalent). The user that runs the hub must be able to connect to `/var/run/tailscale/tailscaled.sock` (often the `tailscale` group).

For a workstation whose models live in `$HOME`:

```bash
./deploy/systemd/install-user.sh --dry-run
make systemd-user-install
```

That user unit starts at login. For a headless box that should stay up with no login session, run `loginctl enable-linger "$USER"`.

For a dedicated service account that should not read `/home`, install [deploy/systemd/tailnet-console.service](deploy/systemd/tailnet-console.service). `ProtectHome=yes` is intentional there. Docker is the other service-style option: [Dockerfile](Dockerfile) and [docker-compose.yml](docker-compose.yml) (`network_mode: host` and the host `tailscaled.sock`). Both default to a read-only inventory; make `DEVICES_CONFIG_PATH` and `PENDING_DEVICES_PATH` writable if the UI should enroll devices.

### Windows

Install Node.js 22+ and the Tailscale app, then build as above. Local `sessions` are not available: `tmux` and Python PTYs are POSIX. Keep `exec`, `files-read`, and `files-write` on the hub entry, and run long interactive work on a Linux or macOS node (or WSL enrolled as its own SSH device).

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\deploy\windows\install-task.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File .\deploy\windows\install-task.ps1
```

The scheduled task starts at logon for the current user and runs [deploy/windows/start-tailnet-console.ps1](deploy/windows/start-tailnet-console.ps1). WhoIs uses the Tailscale service pipe `\\.\pipe\ProtectedPrefix\Administrators\Tailscale\tailscaled` (override with `TAILSCALE_WINDOWS_PIPE`). Pipe ACLs identify the caller; there is no `sameuserproof` file on Windows.

## Managed devices

- **Linux (`transport: ssh`):** Tailscale SSH or OpenSSH + SFTP + `tmux` for `exec`, files, and sessions.
- **Windows (`transport: ssh`):** Two tiers. **Tier 1 (default):** native Windows OpenSSH Server with SFTP (`files-read` / `files-write`) plus a live ephemeral PowerShell terminal (`sessions` with `sessionMode: powershell`). **Tier 2 (optional):** WSL2 enrolled as its own node for POSIX `exec` and persistent resumable `tmux` sessions (`sessionMode: tmux`). SFTP roots use `/C:/Users/...` (backslashes are rejected on the wire). See [Windows managed node setup](#windows-managed-node-setup) below.
- **Remote macOS (`transport: ssh`):** Remote Login or Tailscale SSH. Enable "Allow full disk access for remote users" for `Documents` / `Desktop` / `Downloads`, and `brew install tmux` for sessions.
- **SSH auth order:** Tailscale SSH (`none`), then `SSH_AUTH_SOCK`, then `SSH_PRIVATE_KEY_PATH` if set.

### Windows managed node setup

Windows managed nodes work in two tiers. Tier 1 needs nothing beyond Windows' own OpenSSH Server; Tier 2 adds WSL2 when you want POSIX `exec` and persistent sessions.

#### Tier 1 (default) — Native Windows OpenSSH + PowerShell

Tailscale SSH does not run as an SSH server on Windows. To manage a Windows PC over SFTP (`files-read` / `files-write`) and get a **live PowerShell terminal** (`sessions` with `sessionMode: powershell`), run the **Setup OpenSSH + authorize hub key on Windows** snippet shown in the hub UI (**Connections → Hub SSH Public Key**) in an **Administrator PowerShell** on the Windows machine, or run:

```powershell
Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
Set-Service -Name sshd -StartupType Automatic
Start-Service sshd

New-NetFirewallRule -Name 'Tailnet-OpenSSH-In-TCP' -DisplayName 'OpenSSH Server (Tailscale)' `
  -Enabled True -Direction Inbound -Protocol TCP -LocalPort 22 `
  -RemoteAddress @('100.64.0.0/10', 'fd7a:115c:a1e0::/48') -Profile Any -Action Allow

# Authorize the hub public key in ASCII (no UTF-8 BOM) for both Admin and standard accounts:
$pubKey = '<contents-of-id_ed25519.pub>'
$adminKeys = 'C:\ProgramData\ssh\administrators_authorized_keys'
Add-Content -Path $adminKeys -Value $pubKey -Encoding ascii
icacls.exe "$adminKeys" /inheritance:r /grant "Administrators:F" /grant "SYSTEM:F"
Restart-Service sshd
```

With `sessionMode: powershell`, `sessions` opens a live terminal over an SSH PTY running the backend's hardcoded `powershell.exe -NoLogo` command. It is ephemeral: closing the browser tab or disconnecting ends the PowerShell process. SFTP file access works the same way. Keep `exec` unchecked for this tier — `run-command` needs a POSIX shell (Tier 2).

- **Firewall profile (`-Profile Any`):** Windows commonly classifies the Tailscale adapter as a `Public` network, so a `Private`-only firewall rule still causes port 22 timeouts.
- **Hub host-key checking:** Set `SSH_HOST_KEY_CHECKING=disabled-tailscale` on the hub for OpenSSH-only targets (such as Windows OpenSSH Server) that do not publish Tailscale `sshHostKeys`.

#### Tier 2 (optional) — WSL2 + Tailscale + `tmux`

Enroll the Linux side of the same machine as its own SSH node to get persistent resumable `tmux` sessions (`sessionMode: tmux`), POSIX `exec` (`run-command`), and detached MCP `start-session` / `attach-session` that survive disconnects:

1. Install WSL2 with Ubuntu: `wsl --install -d Ubuntu`.
2. Enable systemd so services survive inside WSL: add the following to `/etc/wsl.conf` inside the distro, then restart WSL (`wsl --shutdown` from Windows):

   ```ini
   [boot]
   systemd=true
   ```

3. Install `tmux` (`sudo apt install tmux`) and the Linux Tailscale client, then join the tailnet with Tailscale SSH enabled: `sudo tailscale up --ssh`.
4. Keep WSL2 in the **default NAT networking mode**. Do not enable `networkingMode=mirrored` in `%USERPROFILE%\.wslconfig`: mirrored mode conflicts with the host Tailscale adapter and breaks peer addressing.
5. Add a logon **Scheduled Task** (Task Scheduler → at logon → `wsl.exe -d Ubuntu -- bash -lc "tailscale status >/dev/null 2>&1; sleep infinity"`) so WSL stays awake and Tailscale + tmux sessions survive after reboots without manually opening a WSL terminal.

Then enroll `windows-desktop-wsl.tailnet-name.ts.net` in the hub (via the hub UI or `devices.yaml`) with `sessionMode: tmux`, `allowedOps: [exec, files-read, files-write, sessions]`, and `allowedRoots` inside `/home/youruser`. See `config/devices.yaml.example` for both tiers as commented examples.

## Adding and enrolling remote devices

1. In the hub UI, scan peers (`GET /api/tailscale/peers`) and click any discovered peer to auto-fill all fields and run live SSH/SFTP auto-detection (`POST /api/tailscale/peers/:hostname/discover`, also available via **Test & Auto-fill SSH**). `transport: local` entries stay file-managed in `devices.yaml`.
2. On a remote node, run [scripts/register-device.sh](scripts/register-device.sh) or the Connections-modal one-liner:

   ```bash
   ./scripts/register-device.sh --hub http://<hub-tailnet-ip>:8420 --user <ssh-user> --root "$HOME" --install-hub-key
   ```

   WhoIs mode binds the hostname to the caller's `Node.Name`. The caller cannot approve or probe their own registration.
3. From another admin device, test SSH (`POST /api/registrations/:hostname/test`) and approve. Approval defaults `allowedOps` to `['files-read']` unless you expand it.

## Local development

`npm run dev` uses `TAILNET_CONSOLE_AUTH_MODE=local-dev` and `TAILNET_CONSOLE_SSH_MODE=mock` (loopback only, no real Tailscale or SSH):

```bash
npm run dev
```

The backend listens on `http://127.0.0.1:8420`. Vite listens on `http://127.0.0.1:5173` and proxies `/api`. Do not use `local-dev` or `mock` in production.

## Bind address

Leave `TAILNET_CONSOLE_HOST` blank to discover the tailnet IP from LocalAPI status, with a fallback to local interfaces in `100.64.0.0/10` or `fd7a:115c:a1e0::/48`. `startBackendWithBindRetry` retries discovery and `EADDRNOTAVAIL` with exponential backoff. If the address never appears, the process exits non-zero so launchd, systemd, or the scheduled task can restart it. It never binds `0.0.0.0`.

## Browser UI

The hub serves a device picker, an `@xterm/xterm` terminal (with per-device last-`tmux` reconnect memory on POSIX/WSL targets and live PowerShell terminals on native Windows OpenSSH targets), a file browser (list, UTF-8 edit, download, upload up to 25 MiB), and the Connections modal. `manifest.webmanifest` and `/sw.js` are included for an installable shell in a secure context. Direct `http://<hub-tailnet-ip>:8420` works over Tailscale without service-worker caching.

## MCP server

`@tailnet-console/mcp` exposes 7 tools over stdio and calls only the hub HTTP/WS API. Run it on the hub beside the local model, or on another authorized node. See [MCP_SETUP.md](MCP_SETUP.md).

| Tool | Required `allowedOps` | Purpose |
| --- | --- | --- |
| `list-devices` | *(inventory)* | Discover MagicDNS hostnames, `transport`, `sessionMode` (`tmux` vs `powershell`), `allowedOps`, and `allowedRoots`. Call this first. |
| `run-command` | `exec` | `argv: string[]` only. 1 MiB output cap. MCP aborts the HTTP call at 35s. |
| `list-files` | `files-read` | List a path inside `allowedRoots`. |
| `read-file` | `files-read` | UTF-8 or base64, up to 10 MiB. |
| `write-file` | `files-write` | UTF-8 or base64, up to 25 MiB. |
| `start-session` | `sessions` | Idempotent detached `tmux` session on `sessionMode: tmux` devices (POSIX hubs and POSIX SSH targets). Rejects with `409 SESSION_MODE_EPHEMERAL` on `sessionMode: powershell` (Windows) devices. |
| `attach-session` | `sessions` | Optional `input`, capture for `waitMs` (50–10,000ms), return `webUrl` and `wsUrl`. On `sessionMode: tmux` devices it detaches without killing `tmux`; on `sessionMode: powershell` devices (`persistent: false`) it streams a live ephemeral PowerShell terminal that exits on disconnect. |

```json
{
  "mcpServers": {
    "tailnet-console": {
      "command": "node",
      "args": ["/path/to/tailnet-agent-manager/packages/mcp/dist/index.js"],
      "env": {
        "TAILNET_CONSOLE_URL": "http://100.x.y.z:8420"
      }
    }
  }
}
```

On Windows, use the `node.exe` path and a normal Windows path in `args`. Use `http://127.0.0.1:8420` only while `npm run dev` is in `local-dev` mode. In production, a loopback URL is rejected as a non-tailnet caller.

## Security baseline

- **Tailnet-only bind:** `validateBindAddress` rejects `0.0.0.0`, `::`, `*`, and LAN/public IPs. `127.0.0.1` is accepted only in `local-dev`.
- **WhoIs and fail-closed allowlists:** Every HTTP request and WebSocket upgrade authenticates `<ip>:<port>` against LocalAPI `/localapi/v0/whois` before routes run. Empty allowlists fail closed unless `auth.allowAllTailnetUsers: true`. Non-empty `allowedUsers`, `allowedTags`, and `allowedNodes` must all match.
- **CSRF, CSWSH, and DNS rebinding:** `Host` must be the bound address or the hub's own MagicDNS name (`transport: local`). Cross-site `Sec-Fetch-Site` and mismatched `Origin` are rejected. JSON bodies require `application/json`; raw uploads require `application/octet-stream`.
- **SSH targets:** Remote hostnames must be `.ts.net` names that resolve to Tailscale IPs. `SSH_HOST_KEY_CHECKING=strict` checks LocalAPI `sshHostKeys` (requires Tailscale SSH on peers; use `disabled-tailscale` for OpenSSH-only peers like Windows OpenSSH Server or macOS Remote Login).
- **No shell injection:** `exec` takes `argv: string[]`, uses `execFile` with `shell: false` locally, and POSIX-quotes every argument over SSH.
- **Paths:** The shared validator rejects relative paths, backslashes, control characters, and `..`. Windows hub roots are normalized to `/C:/...` before that check, then mapped back to native paths only inside `LocalTransport`. Reads and writes resolve `realpath` and refuse symlink escapes. `O_NOFOLLOW` is used where the operating system provides it.
- **Audit:** Allow, deny, and error events go to `AUDIT_LOG_PATH`.

See [SECURITY.md](SECURITY.md).

## Limits

| Area | Current behavior |
| --- | --- |
| Tailscale SSH check mode | No interactive check-mode banner or auth URL in the UI or MCP error. |
| Local `tmux` | Missing `tmux` returns `503` with an install hint for macOS or Linux. Native Windows returns `503` for local PTY sessions. |
| Dev shims | `local-dev` and `mock` are for offline development. Production units set `tailscale-whois` and `ssh2`. |
| File operations | List, read, download, and upload work on `local` and `ssh`. `mkdir`, rename, and delete are not exposed. |

## Support

If this project is useful to you, consider supporting development via [GitHub Sponsors](https://github.com/sponsors/invee123) or [Ko-fi](https://ko-fi.com/grantmarsh).
