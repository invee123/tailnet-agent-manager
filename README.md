# tailnet-console (`tailnet-agent-manager`)

A Tailscale-native control plane designed around an always-on **macOS hub** (or Linux host). It manages the hub locally (`transport: local`), fans out over Tailscale SSH / OpenSSH + SFTP (`transport: ssh`) to **Linux, Windows, and macOS** tailnet devices, exposes resumable `tmux` terminal sessions (`tmux new -A -s <name>`) and a file browser in the browser, and provides an MCP stdio server backed strictly by the service's HTTP/WebSocket API.

## Architecture

```text
                                     +------------------------------------------------------+
+------------------------+  HTTP /   | Always-On macOS Hub (my-macbook.tailnet-name.ts.net) |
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
                                     | ~/, etc.            |   | Linux / Windows / macOS    |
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

### Hub & Node Model

- **Hub (`transport: local`):** The always-on host running `@tailnet-console/backend` (serving the REST/WS API and built frontend). It manages itself locally without an SSH server, persists `devices.yaml`, `pending-devices.json`, and `audit.jsonl`, and binds strictly to its Tailscale IP (`100.64.0.0/10` / `fd7a:115c:a1e0::/48`, default port `8420`).
- **Managed Nodes (`transport: ssh`):** Remote tailnet peers keyed by MagicDNS hostname (`<node>.<tailnet>.ts.net`) and accessed over SSH + SFTP (`Ssh2Transport`).
- **Clients:** The browser/PWA UI and `@tailnet-console/mcp` (running on the hub or any authorized tailnet node). Because the backend authenticates each caller's direct Tailscale TCP socket via LocalAPI WhoIs, clients should connect directly over Tailscale (`http://<hub-tailnet-ip>:8420`) rather than through a loopback reverse proxy (such as `tailscale serve` forwarding to `127.0.0.1`).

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
   - Update `auth.allowedUsers` (and optionally `auth.allowedTags` / `auth.allowedNodes`) in `~/.config/tailnet-console/devices.yaml`. Production `tailscale-whois` mode fails closed (`403 AUTH_POLICY_EMPTY`) if all allowlists are empty unless `auth.allowAllTailnetUsers: true` is explicitly set.
   - Configure Tailscale ACLs so only trusted admin devices can reach TCP port `8420` on the hub.
4. Build all workspace packages:
   ```bash
   npm run build
   ```

## Managed Devices: Linux, Windows, and macOS

- **macOS Hub (`transport: local`):** Executes argv arrays directly via `child_process.execFile(..., { shell: false })`, validates files with `fs.realpath` + `lstat`/`O_NOFOLLOW`, and attaches to local `tmux` sessions — no SSH server required on the Mac.
- **Linux (`transport: ssh`):** Works with Tailscale SSH or OpenSSH + SFTP + `tmux` for full `exec`, `files-read`, `files-write`, and `sessions` support.
- **Windows (`transport: ssh`):** Works with Windows OpenSSH Server (or WSL SSH) for SFTP file operations (OpenSSH SFTP roots use `/C:/Users/<user>/Projects`; backslashes are rejected). `Ssh2Transport.exec` and `sessions` (`tmux`) use POSIX single-quote escaping and require a POSIX shell (such as WSL or bash); omit `exec` and `sessions` from `allowedOps` for native Windows `cmd.exe` OpenSSH targets.
- **Remote macOS (`transport: ssh`):** Enable Remote Login (SSH) or Tailscale SSH on the remote Mac, enable **"Allow full disk access for remote users"** if exposing `Documents`/`Desktop`/`Downloads`, install `tmux` (`brew install tmux`) for `sessions`, and configure `allowedRoots` (e.g., `/Users/<user>`).
- **Remote SSH Authentication Order:** `Ssh2Transport` tries Tailscale SSH (`none` auth) first, then `SSH_AUTH_SOCK` (`ssh-agent`), then `SSH_PRIVATE_KEY_PATH` if configured (for example, `ssh-keygen -t ed25519 -f ~/.config/tailnet-console/id_ed25519 -N ""`).

## Adding & Enrolling Remote Devices from the Hub

Once the hub is running, remote devices can be onboarded without manually editing `devices.yaml`:

1. **Hub UI (`Connections` modal or `+ Add` button):**
   - **Scan Tailscale Peers (`GET /api/tailscale/peers`):** Queries the hub's Tailscale LocalAPI `/localapi/v0/status` to list online/offline tailnet nodes and pre-fill new `ssh` device entries.
   - **Add / Edit / Remove (`POST /api/devices`, `PUT /api/devices/:device`, `DELETE /api/devices/:device`):** Validates MagicDNS hostnames, SSH usernames, `allowedOps`, and `allowedRoots`, then atomically persists updates to `DEVICES_CONFIG_PATH`. `transport: local` hub entries are immutable via the API and remain file-managed in `devices.yaml`.
2. **Remote Self-Registration + Pending Approval Queue (`POST /api/registrations`):**
   - On any remote tailnet node, run [scripts/register-device.sh](scripts/register-device.sh) (or copy the Bash/PowerShell one-liner from the hub's **Connections** modal):
     ```bash
     ./scripts/register-device.sh --hub http://<hub-tailnet-ip>:8420 --user <ssh-user> --root "$HOME" --install-hub-key
     ```
   - Defaults to `$HOME` (`~/`) and `exec`, `files-read` (pass `--op files-write` / `--op sessions` when needed). Pass `--install-hub-key` to fetch the hub's public key from `GET /api/enrollment/ssh-pubkey` (when `SSH_PRIVATE_KEY_PATH` is set, the hub reads `${SSH_PRIVATE_KEY_PATH}.pub` or derives the public key without exposing private key material) and append it idempotently to `~/.ssh/authorized_keys`.
   - In `tailscale-whois` mode, the hub binds the submission's MagicDNS hostname strictly to the caller's WhoIs `Node.Name` (`403` on mismatch), stores it in `PENDING_DEVICES_PATH` (`pending-devices.json`), and prevents a remote device from approving or probing its own registration (`403` on self-approval).
   - Review `allowedOps` (`POST /api/registrations/:hostname/approve` defaults to `['files-read']` unless expanded) and `allowedRoots` (non-empty required for remote devices) on the hub UI (**Pending Remote Approvals**), click **Test SSH** (`POST /api/registrations/:hostname/test`) to verify SSH/SFTP/`tmux` connectivity before approving, and click **Approve & Add Device** (`POST /api/registrations/:hostname/approve`) or **Reject** (`DELETE /api/registrations/:hostname`).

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
   - Auto-detects `node` (`/opt/homebrew/bin/node`, `/usr/local/bin/node`, `~/.local/bin/node`, or `PATH`), loads at user login (`RunAtLoad`) in `gui/$(id -u)`, logs to `~/Library/Logs/tailnet-console/stdout.log` and `stderr.log`, and loads `~/.config/tailnet-console/env` at startup via [start-tailnet-console.sh](deploy/launchd/start-tailnet-console.sh).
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

## Browser UI & Installable PWA

- **Terminal & Files:** The web UI served by the hub includes a device picker, an `@xterm/xterm` terminal with per-device **Reconnect last** `tmux` session memory (`localStorage`), a file browser (directory listing, UTF-8 text editor, raw download, and raw upload up to 25 MiB), and the **Connections** modal for peer discovery and pending approvals.
- **PWA Shell:** `manifest.webmanifest` and `/sw.js` are bundled for installable app-shell support when served in a browser secure context (`window.isSecureContext`, such as `http://127.0.0.1` in `local-dev`); direct `http://<hub-tailnet-ip>:8420` access over Tailscale works in desktop and mobile browsers without service-worker caching.

## MCP Server Usage

`@tailnet-console/mcp` exposes 7 tools over stdio and communicates exclusively with the backend's HTTP/WS API via `TAILNET_CONSOLE_URL`. It can run locally on the hub or on any authorized tailnet node (authenticated by that node's Tailscale WhoIs identity). See [MCP_SETUP.md](MCP_SETUP.md) for the complete copy-pasteable setup guide covering both **hub-only** and **remote client-node** MCP deployments.

| Tool | Required `allowedOps` | Purpose & Notes |
| --- | --- | --- |
| `list-devices` | *(inventory)* | Call first to discover exact MagicDNS hostnames, `transport`, `allowedOps`, and `allowedRoots`. |
| `run-command` | `exec` | Runs `argv: string[]` (never raw shell strings); 1 MiB output cap and 35s MCP HTTP client timeout. |
| `list-files` | `files-read` | Lists entries in a canonical POSIX path inside `allowedRoots`. |
| `read-file` | `files-read` | Reads UTF-8 text or base64 binary (up to 10 MiB) inside `allowedRoots`. |
| `write-file` | `files-write` | Writes UTF-8 or base64 content (up to 25 MiB) inside `allowedRoots`. |
| `start-session` | `sessions` | Creates or ensures a detached `tmux` session (`[a-zA-Z0-9._-]`). |
| `attach-session` | `sessions` | Attaches via WebSocket, optionally sends `input`, captures output (`waitMs` 50–10,000ms), detaches cleanly, and returns `webUrl` / `wsUrl` for human handoff. |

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

Use `"TAILNET_CONSOLE_URL": "http://127.0.0.1:8420"` during `TAILNET_CONSOLE_AUTH_MODE=local-dev` testing. See [AGENTS.md](AGENTS.md) for coding-agent, security, and MCP operator conventions.

## Alternative Deployment (Linux Host — Optional)

Linux `systemd` and Docker configurations are included for running the hub on a Linux host instead of macOS:

- **systemd:** [deploy/systemd/tailnet-console.service](deploy/systemd/tailnet-console.service) with `TAILSCALE_LOCALAPI=unix` and `TAILSCALE_SOCKET=/var/run/tailscale/tailscaled.sock` in `/etc/tailnet-console/env`.
- **Docker Compose:** [Dockerfile](Dockerfile) and [docker-compose.yml](docker-compose.yml) (`network_mode: host` + `/var/run/tailscale/tailscaled.sock:ro`, plus a commented Tailscale sidecar).
- **Read-only inventory default:** Both `tailnet-console.service` (`ReadOnlyPaths=/etc/tailnet-console`) and `docker-compose.yml` (`devices.yaml:ro`) mount inventory read-only by default; make `DEVICES_CONFIG_PATH` and `PENDING_DEVICES_PATH` writable if enabling runtime UI/API enrollment.

## Security Baseline

- **Tailnet-only bind:** `validateBindAddress` unconditionally rejects `0.0.0.0`, `::`, `*`, and LAN/public IPs. Production requires an IP in `100.64.0.0/10` or `fd7a:115c:a1e0::/48`; `127.0.0.1` is accepted only when `TAILNET_CONSOLE_AUTH_MODE=local-dev`.
- **Tailscale identity & fail-closed allowlists:** Every HTTP request and WebSocket upgrade authenticates the caller `<ip>:<port>` against Tailscale LocalAPI `/localapi/v0/whois` (via `macos-tcp` on macOS or `unix` socket on Linux) before upgrading or dispatching routes, enforcing `auth.allowedUsers`, `auth.allowedTags`, and `auth.allowedNodes` (empty allowlists fail closed unless `auth.allowAllTailnetUsers: true`).
- **CSRF, CSWSH & DNS-rebinding protection:** Validates `Host` against the bound address or the hub's own MagicDNS name (`transport: local` in `devices.yaml`; loopback only in `local-dev`). A different `.ts.net` name is rejected. Cross-site `Sec-Fetch-Site` and mismatched `Origin` headers are rejected on HTTP and WebSocket upgrades. `Content-Type` must be `application/json` or `application/octet-stream`. Responses set `X-Frame-Options: DENY` and a CSP with `frame-ancestors 'none'` and `connect-src 'self'`. Non-empty `auth.allowedUsers`, `auth.allowedTags`, and `auth.allowedNodes` lists are combined: a caller must match every list that is set.
- **Strict `.ts.net` SSH targets & host key pinning:** Remote `ssh` targets require `.ts.net` MagicDNS hostnames resolving to Tailscale IPs (`100.64.0.0/10` or `fd7a:115c:a1e0::/48`); `SSH_HOST_KEY_CHECKING=strict` verifies remote host keys against LocalAPI `/localapi/v0/status` `sshHostKeys` (SHA-256). The code default remains `disabled-tailscale`; `deploy/tailnet-console.env.example` sets `strict`.
- **No shell injection:** `run-command` accepts `argv: string[]` only (`validateArgv`), rejects NUL bytes, uses `child_process.execFile(..., { shell: false })` with sanitized env/PATH on `transport: local`, and POSIX single-quotes every arg on `transport: ssh`.
- **Path & symlink safety:** Rejects relative paths, backslashes, control chars, and `..` lexically; resolves `fs.realpath()` (plus `lstat` dangling-symlink rejection and `O_NOFOLLOW` on `local`, and `sftp.lstat` + `sftp.realpath()` on `ssh`) to enforce per-device `allowedRoots`.
- **Per-device `allowedOps` & resilient audit log:** Fails closed per operation (`exec`, `files-read`, `files-write`, `sessions`), blocks self-enrollment via `/api/devices` and `/api/registrations`, and logs every allow, deny, and error event to `AUDIT_LOG_PATH` (recovering cleanly across transient write failures).

See [SECURITY.md](SECURITY.md) for the threat model, mandatory Tailscale ACL guidance, and vulnerability reporting.

## Stubs & TODOs

| Area | Current State | Next Step |
| --- | --- | --- |
| Tailscale SSH check mode | No interactive check-mode banner/URL forwarding. | Surface keyboard-interactive / auth-URL prompts to the UI and MCP error payload. |
| Local `tmux` prerequisite | `LocalTransport` returns clear `503` (`tmux not found; install with \`brew install tmux\``) when missing. | Run `brew install tmux` on macOS before using local sessions. |
| Dev/test shims | `TAILNET_CONSOLE_SSH_MODE=mock` and `TAILNET_CONSOLE_AUTH_MODE=local-dev` exist for offline development and tests. | Keep disabled in production (`launchd` / `systemd` / `docker-compose.yml` enforce `tailscale-whois` + `ssh2`). |
| File operations | List, read/edit UTF-8 text, raw download, and raw upload are implemented on both `local` and `ssh`. | Add `mkdir`, `rename`, and guarded delete endpoints/UI if needed. |
