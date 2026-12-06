# tailnet-console (`tailnet-agent-manager`)

A Tailscale-native control plane designed around an always-on **macOS hub** (or Linux host). It manages the hub locally (`transport: local`), fans out over Tailscale SSH / OpenSSH + SFTP (`transport: ssh`) to **Linux, Windows, and macOS** tailnet devices, exposes resumable `tmux` terminal sessions (`tmux new -A -s <name>`) and a file browser in the browser, and provides an MCP stdio server backed strictly by the service's HTTP/WebSocket API.

## Architecture

```text
                                     +------------------------------------------------------+
+------------------------+  HTTPS /  | Always-On macOS Hub (my-macbook.tailnet-name.ts.net) |
| Browser (xterm.js +    |  WS       |   Bind: Tailscale IP ONLY (100.x.y.z:8420)           |
| File Browser)          |<--------->|   Auth: Tailscale LocalAPI (macos-tcp / unix)        |
+------------------------+           |   Policy: allowedOps + allowedRoots + audit.jsonl    |
                                     +----------+-------------------------------+-----------+
+------------------------+  HTTP / WS           |                               |
| Local AI Coding Agents |<---------------------+                               |
| on Hub                 |           +----------v----------+         +---------v---------+
| -> MCP Server (stdio)  |           | LocalTransport      |         | Ssh2Transport     |
+------------------------+           | (execFile, realpath,|         | (Tailscale SSH /  |
                                     |  Python3 PTY + tmux)|         |  OpenSSH + SFTP)  |
                                     +----------+----------+         +---------+---------+
                                                |                              |
                                                v                              v
                                     +---------------------+   +----------------------------+
                                     | Local macOS Host    |   | Remote Tailnet Devices     |
                                     | ~/Projects, etc.    |   | Linux / Windows / macOS    |
                                     +---------------------+   +----------------------------+
```

```mermaid
flowchart LR
  Browser["Browser UI (xterm.js + Files)"] <-->|"HTTP / WS (100.x.y.z:8420)"| Backend["macOS Hub Backend Service"]
  Agents["Local AI Agents"] <-->|"MCP stdio"| MCP["@tailnet-console/mcp"]
  MCP <-->|"HTTP / WS API"| Backend
  Backend <-->|"127.0.0.1:ipnport + sameuserproof"| TailscaleApp["Standalone Tailscale.app LocalAPI"]
  Backend -->|"Append-only JSONL"| Audit["~/Library/Logs/tailnet-console/audit.jsonl"]
  Backend <-->|"transport: local (execFile / fs / tmux)"| MacHost["Local macOS Hub"]
  Backend <-->|"transport: ssh (SSH + SFTP)"| RemoteNodes["Linux / Windows / macOS Devices"]
```

## Stack Decisions

**Chosen stack:** Single-language **TypeScript + Node.js (v22+/v24) npm workspaces monorepo** (`shared`, `backend`, `frontend`, `mcp`), using `ssh2`, `ws`, `yaml`, `@xterm/xterm`, Vite, and `@modelcontextprotocol/sdk`.

### Why Node/TypeScript + Local Transport on macOS

1. **Shared wire & security contracts without codegen:** `@tailnet-console/shared` holds the WebSocket frame union types, API DTOs, path validator, `allowedOps` policy, and `validateBindAddress` used identically by backend, browser UI, and MCP client.
2. **Official MCP SDK alignment:** `@modelcontextprotocol/sdk` runs directly over stdio next to local coding agents on the hub, talking only to the backend HTTP/WS API.
3. **Local PTY without `node-pty` native compilation or broken `script` pipes:** For `transport: local` terminal sessions, the backend uses macOS's built-in `/usr/bin/python3` stdlib `pty.openpty()` + `TIOCSWINSZ` resize control pipe (fd 3) to spawn `tmux new-session -A -s <name>`. Avoiding C++ native addons keeps `npm install` toolchain-free across Node updates and Linux Docker builds. BSD `/usr/bin/script -q /dev/null` exits with `script: tcgetattr/ioctl: Operation not supported on socket` when spawned with piped stdin from Node and provides no out-of-band resize channel.
4. **Zero extra tailnet node:** Using Node with the host `Tailscale.app` LocalAPI avoids maintaining a separate embedded `tsnet` node identity while keeping one TypeScript codebase.

## Setup (macOS Primary)

1. Install Node workspace dependencies:
   ```bash
   npm install
   ```
2. Install `tmux` via Homebrew if you want resumable terminal sessions (`sessions` op) on the macOS hub:
   ```bash
   brew install tmux
   ```
3. Create your local config directory, device inventory, and env file:
   ```bash
   mkdir -p ~/.config/tailnet-console ~/Library/Logs/tailnet-console
   cp config/devices.yaml.example ~/.config/tailnet-console/devices.yaml
   cp deploy/tailnet-console.env.example ~/.config/tailnet-console/env
   chmod 0640 ~/.config/tailnet-console/env ~/.config/tailnet-console/devices.yaml
   ```
   Edit `~/.config/tailnet-console/devices.yaml`:
   - Replace the example MagicDNS hostnames (`my-macbook.tailnet-name.ts.net`, `linux-workstation.tailnet-name.ts.net`, `windows-desktop.tailnet-name.ts.net`) with real MagicDNS names from `tailscale status`.
   - Update `sshUser`, `allowedOps`, and `allowedRoots` for each device.
   - Update `auth.allowedUsers` with your Tailscale login email (or set `allowedUsers: []` to allow any user on your tailnet).
4. Build all workspace packages:
   ```bash
   npm run build
   ```

## Managed Devices: Linux, Windows, and macOS

- **macOS Hub (`transport: local`):** Executes argv arrays directly via `child_process.execFile(..., { shell: false })`, validates files with `fs.realpath` + `lstat`/`O_NOFOLLOW`, and attaches to local `tmux` sessions — no SSH server required on the Mac.
- **Linux (`transport: ssh`):** Works with Tailscale SSH or OpenSSH + SFTP + `tmux` for full `exec`, `files-read`, `files-write`, and `sessions` support.
- **Windows (`transport: ssh`):** Works with Windows OpenSSH Server (or WSL SSH) for `exec` and SFTP file operations. POSIX `tmux` (`sessions`) requires targeting WSL or a POSIX shell environment; omit `sessions` from `allowedOps` for native Windows OpenSSH targets.
- **Remote macOS (`transport: ssh`):** Enable Remote Login (SSH) or Tailscale SSH on the remote Mac and configure `allowedRoots` under `/Users/<user>/...`.

## Adding & Enrolling Remote Devices from the Hub

Once the hub is running, remote devices can be onboarded without manually editing `devices.yaml`:

1. **Hub UI (`Add / Enroll` tab or `+ Add` button):**
   - **Scan Tailscale Peers (`GET /api/tailscale/peers`):** Queries the hub's Tailscale LocalAPI `/localapi/v0/status` to list online/offline tailnet nodes and pre-fill new `ssh` device entries.
   - **Add / Edit / Remove (`POST /api/devices`, `PUT /api/devices/:device`, `DELETE /api/devices/:device`):** Validates MagicDNS hostnames, SSH usernames, `allowedOps`, and `allowedRoots`, then atomically persists updates to `DEVICES_CONFIG_PATH`. `transport: local` hub entries are immutable via the API and remain file-managed in `devices.yaml`.
2. **Remote Self-Registration + Pending Approval Queue (`POST /api/registrations`):**
   - On any remote tailnet node, run [scripts/register-device.sh](scripts/register-device.sh) (or copy the Bash/PowerShell one-liner from the hub's **Add / Enroll** tab):
     ```bash
     ./scripts/register-device.sh --hub http://<hub-tailnet-ip>:8420 --user <ssh-user> --root "$HOME/Projects" --install-hub-key
     ```
   - Defaults follow least privilege (`$HOME/Projects` and `exec`, `files-read`; pass `--op files-write` / `--op sessions` when needed). Pass `--install-hub-key` to fetch the hub's public key from `GET /api/enrollment/ssh-pubkey` (when `SSH_PRIVATE_KEY_PATH` is set) and append it idempotently to `~/.ssh/authorized_keys`.
   - In `tailscale-whois` mode, the hub binds the submission's MagicDNS hostname strictly to the caller's WhoIs `Node.Name` (`403` on mismatch), stores it in `PENDING_DEVICES_PATH` (`pending-devices.json`), and prevents a remote device from approving or probing its own registration (`403` on self-approval).
   - Review `allowedOps` and `allowedRoots` (non-empty required for remote devices) on the hub UI (**Pending Remote Approvals**), click **Test SSH** (`POST /api/registrations/:hostname/test`) to verify SSH/SFTP/`tmux` connectivity before approving, and click **Approve & Add Device** (`POST /api/registrations/:hostname/approve`) or **Reject** (`DELETE /api/registrations/:hostname`).

## Local Development (No Real Devices Required)

`npm run dev` defaults to `TAILNET_CONSOLE_AUTH_MODE=local-dev` (loopback-only `127.0.0.1` bypass) and `TAILNET_CONSOLE_SSH_MODE=mock` (in-memory virtual filesystem + echo `tmux` PTY):

```bash
npm run dev
```

- Backend listens on `http://127.0.0.1:8420` (configurable via `TAILNET_CONSOLE_PORT`).
- Vite frontend dev server listens on `http://127.0.0.1:5173` and proxies `/api` + WebSockets to `8420`.

## Tailscale on macOS (Standalone App & LocalAPI Auth)

macOS hosts running the **standalone macOS Tailscale app** (`io.tailscale.ipn.macsys` at `/Applications/Tailscale.app`, backed by a macOS network system extension) do not expose a Unix socket at `/var/run/tailscale/tailscaled.sock`.

- **Loopback TCP LocalAPI (`TAILSCALE_LOCALAPI=macos-tcp`, default on `darwin`):**
  1. The backend reads the symlink `/Library/Tailscale/ipnport` to discover the dynamic loopback port (restarted Tailscale instances pick a new port).
  2. It reads the secret token from `/Library/Tailscale/sameuserproof-<port>` (`0640 root:admin`, readable by users in the `admin` group).
  3. Requests to `http://127.0.0.1:<port>/localapi/v0/...` send `Sec-Tailscale: localapi` and HTTP Basic auth with an **empty username** (`:<token>`).
  4. Credentials are cached briefly in memory (5s TTL); on `401` or connection errors (`ECONNREFUSED`, etc.) the client clears its cache, re-reads `ipnport` + `sameuserproof-<port>`, and retries once.
  5. **Secret hygiene:** The proof token is read only at runtime and stripped from error messages, logs, audit JSONL, plists, and env files.
- **Alternative LocalAPI modes:** Set `TAILSCALE_LOCALAPI=unix` (default on Linux) with `TAILSCALE_SOCKET=/var/run/tailscale/tailscaled.sock` for open-source `tailscaled` or Linux hosts, or override `TAILSCALE_LOCALAPI_PORT` / `TAILSCALE_LOCALAPI_PROOF_FILE` if needed.

## Bind-to-Tailnet-IP & Early-Boot Retry

- On macOS, the tailnet IPv4 (`100.x.y.z`) lives on a system-extension `utun` interface (e.g., `utun6`).
- At early login/boot or while Tailscale is restarting, that `utun` address may not be present yet.
- Leave `TAILNET_CONSOLE_HOST` blank in your env file to auto-discover the tailnet IP from LocalAPI `/localapi/v0/status` (with `os.networkInterfaces()` tailnet-range fallback), or pin it explicitly to `100.x.y.z`.
- `startBackendWithBindRetry` retries IP discovery and `EADDRNOTAVAIL` bind errors with exponential backoff (`TAILNET_CONSOLE_BIND_RETRIES`, `TAILNET_CONSOLE_BIND_RETRY_MS`).
- If the tailnet interface still isn't ready, the backend exits non-zero so `launchd` (`KeepAlive: true`, `ThrottleInterval: 10`) restarts it cleanly. **It never falls back to `0.0.0.0`.**

## Deployment (macOS Primary — launchd)

1. Preview what will be installed (non-destructive dry run + `plutil -lint`):
   ```bash
   ./deploy/launchd/install.sh --dry-run
   ```
2. Install and start the LaunchAgent (`~/Library/LaunchAgents/dev.tailnet-console.agent.plist` by default):
   ```bash
   make launchd-install
   ```
   - Optional flags on `install.sh` / `uninstall.sh`: `--label <custom-label>`, `--node </path/to/node>`, `--env-file </path/to/env>`.
   - Auto-detects `node` (`~/.local/bin/node`, `/opt/homebrew/bin/node`, `/usr/local/bin/node`, or `PATH`), loads at user login (`RunAtLoad`) in `gui/$(id -u)`, logs to `~/Library/Logs/tailnet-console/stdout.log` and `stderr.log`, and loads `~/.config/tailnet-console/env` at startup via [start-tailnet-console.sh](deploy/launchd/start-tailnet-console.sh).
   - **Run-after-login note:** User LaunchAgents in `gui/$(id -u)` start when your user logs into the macOS GUI session (not before login at FileVault/loginwindow).
3. Uninstall without touching other LaunchAgents, configs, or logs:
   ```bash
   make launchd-uninstall
   ```

## Power & Always-On Sleep Prevention (MacBook)

If running the hub on a MacBook, macOS may still sleep when idle or when the lid is closed:

- **Prevent idle sleep on AC power:**
  ```bash
  sudo pmset -c sleep 0
  ```
  Or in **System Settings → Energy / Battery**, enable **"Prevent automatic sleeping on power adapter when the display is off"** (keep Wake for network access / `womp=1` enabled).
- **Closed-lid (clamshell) caveat:** Even with `pmset -c sleep 0`, closing a MacBook lid on AC power **without an external display attached** will still put macOS to sleep unless you run in clamshell mode (AC power + external monitor + external input) or explicitly disable sleep via `pmset disablesleep 1` (use carefully: disabling sleep prevents normal thermal sleep in a bag).
- **LaunchAgent `caffeinate` option:** Setting `TAILNET_CONSOLE_CAFFEINATE=1` in `~/.config/tailnet-console/env` makes [start-tailnet-console.sh](deploy/launchd/start-tailnet-console.sh) wrap the backend with `/usr/bin/caffeinate -i -s` (prevents idle and AC-system sleep while the backend runs). Alternatively, attach manually to a running PID with `caffeinate -i -s -w <backend_pid>`.

## MCP Server Usage

`@tailnet-console/mcp` exposes 7 tools (`list-devices`, `run-command`, `list-files`, `read-file`, `write-file`, `start-session`, `attach-session`) over stdio and communicates exclusively with the backend's HTTP/WS API via `TAILNET_CONSOLE_URL`.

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

Use `"TAILNET_CONSOLE_URL": "http://127.0.0.1:8420"` during `TAILNET_CONSOLE_AUTH_MODE=local-dev` testing.

## Alternative Deployment (Linux Host — Optional)

Linux `systemd` and Docker configurations are included for running the hub on a Linux host instead of macOS:

- **systemd:** [deploy/systemd/tailnet-console.service](deploy/systemd/tailnet-console.service) with `TAILSCALE_LOCALAPI=unix` and `TAILSCALE_SOCKET=/var/run/tailscale/tailscaled.sock` in `/etc/tailnet-console/env`.
- **Docker Compose:** [Dockerfile](Dockerfile) and [docker-compose.yml](docker-compose.yml) (`network_mode: host` + `/var/run/tailscale/tailscaled.sock:ro`, plus a commented Tailscale sidecar).

## Security Baseline

- **Tailnet-only bind:** `validateBindAddress` unconditionally rejects `0.0.0.0`, `::`, `*`, and LAN/public IPs. Production requires an IP in `100.64.0.0/10` or `fd7a:115c:a1e0::/48`; `127.0.0.1` is accepted only when `TAILNET_CONSOLE_AUTH_MODE=local-dev`.
- **Tailscale identity:** Every HTTP request and WebSocket upgrade authenticates the caller `<ip>:<port>` against Tailscale LocalAPI `/localapi/v0/whois` (via `macos-tcp` on macOS or `unix` socket on Linux) before upgrading or dispatching routes, with optional `auth.allowedUsers` and `auth.allowedTags` allowlists.
- **No shell injection:** `run-command` accepts `argv: string[]` only (`validateArgv`), rejects NUL bytes, uses `child_process.execFile(..., { shell: false })` on `transport: local`, and POSIX single-quotes every arg on `transport: ssh`.
- **Path & symlink safety:** Rejects relative paths, control chars, and `..` lexically; resolves `fs.realpath()` (plus `lstat` dangling-symlink rejection and `O_NOFOLLOW` on `local` writes, or `sftp.realpath()` on `ssh`) to enforce per-device `allowedRoots`.
- **Per-device `allowedOps` & append-only audit log:** Fails closed per operation (`exec`, `files-read`, `files-write`, `sessions`) and logs every allow, deny, and error event to `AUDIT_LOG_PATH`.

## Stubs & TODOs

| Area | Current State | Next Step |
| --- | --- | --- |
| SSH host key checking | `SSH_HOST_KEY_CHECKING=disabled-tailscale` relies on Tailscale WireGuard peer identity (`hostVerifier: () => true`); `strict` fails closed (`501`). | Query LocalAPI `/localapi/v0/status` (`Peer.SSH_HostKeys`) or load `known_hosts` when `strict` is enabled. |
| Tailscale SSH check mode | No interactive check-mode banner/URL forwarding. | Surface keyboard-interactive / auth-URL prompts to the UI and MCP error payload. |
| Local `tmux` prerequisite | `LocalTransport` returns clear `503` (`tmux not found; install with \`brew install tmux\``) when missing. | Run `brew install tmux` on macOS before using local sessions. |
| Dev/test shims | `TAILNET_CONSOLE_SSH_MODE=mock` and `TAILNET_CONSOLE_AUTH_MODE=local-dev` exist for offline development and tests. | Keep disabled in production (`launchd` / `systemd` / `docker-compose.yml` enforce `tailscale-whois` + `ssh2`). |
| File operations | List, read/edit UTF-8 text, raw download, and raw upload are implemented on both `local` and `ssh`. | Add `mkdir`, `rename`, and guarded delete endpoints/UI if needed. |
