# AGENTS.md — Coding & Operator Agent Conventions

## Workspace Layout

- `packages/shared`: Pure TypeScript contracts, WebSocket frame schemas, and security primitives. **Zero `node:*` imports** (bundled by Vite in the browser).
- `packages/backend`: HTTP/WebSocket daemon (`http`, `ws`, `ssh2`, `yaml`), Tailscale LocalAPI WhoIs auth (`macos-tcp`, `unix`, or `windows-pipe`), `LocalTransport` + `Ssh2Transport` (`RoutingTransport`), JSONL audit log, and static asset serving.
- `packages/frontend`: Browser/PWA UI (`@xterm/xterm`, `@xterm/addon-fit`, `manifest.webmanifest`, `sw.js`, Connections intake modal, per-device last-`tmux`-session reconnect store, Vite). No direct SSH or local-exec logic.
- `packages/mcp`: Stdio MCP server (`@modelcontextprotocol/sdk`, `zod`, `ws`) calling **only** the backend HTTP/WebSocket API.
- `scripts/register-device.sh`: Remote node self-registration helper (with optional `--install-hub-key`).
- `deploy/launchd`: macOS LaunchAgent (`dev.tailnet-console.agent.plist`, `install.sh`, `uninstall.sh`, `start-tailnet-console.sh`).
- `deploy/systemd`: Linux system unit (`tailnet-console.service`) and user-unit installer (`install-user.sh`) for a hub that reads local-model files in `$HOME`.
- `deploy/windows`: Windows logon task (`install-task.ps1`, `start-tailnet-console.ps1`).
- `deploy/tailnet-console.env.example`, `Dockerfile`, `docker-compose.yml`: Env template and Linux container hub files.
- `config/devices.yaml.example`: Tracked sample inventory. Never commit real `config/devices.yaml`.
- `MCP_SETUP.md`: End-to-end hub-only and remote client-node MCP setup guide (keep in sync with `packages/mcp` and `README.md`).

## Hub, Node, and Client Architecture

- **Hub (Control Plane Host):** The machine running the local model and `@tailnet-console/backend` (REST/WS API + built frontend). macOS uses `launchd`, Linux uses a systemd user unit (or a system unit / Docker), and Windows uses a logon scheduled task. Binds strictly to its Tailscale IP (`100.64.0.0/10` or `fd7a:115c:a1e0::/48`, default port `8420`; `127.0.0.1` only in `local-dev`). Manages itself via `transport: local` (no SSH server required; `~/` expands in `allowedRoots`; on Windows those roots are stored as `/C:/...`; immutable via HTTP API — edit in `devices.yaml`). Persists inventory (`DEVICES_CONFIG_PATH`), pending intake queue (`PENDING_DEVICES_PATH`, defaults beside `devices.yaml` as `pending-devices.json`), and append-only audit log (`AUDIT_LOG_PATH`).
- **Managed Nodes (Remote Tailnet Devices):** Keyed strictly by MagicDNS hostname (`<node>.<tailnet>.ts.net`), accessed over `transport: ssh` (`Ssh2Transport` + SFTP).
  - SSH auth order in `Ssh2Transport`: `'none'` (Tailscale SSH) -> `SSH_AUTH_SOCK` (`ssh-agent`) -> `SSH_PRIVATE_KEY_PATH` (optional fallback key; public key served read-only at `GET /api/enrollment/ssh-pubkey`).
  - **Hub (`transport: local`):** `execFile(..., { shell: false })`, `fs.realpath` + `lstat`/`O_NOFOLLOW` where the OS provides it. macOS and Linux sessions use `python3` PTY + local `tmux` (`brew install tmux` or the distro package). Native Windows hubs support `exec` and files; local `tmux` sessions return `503`.
  - **Linux (`transport: ssh`):** Tailscale SSH or OpenSSH + SFTP + `tmux` (full `exec`, `files-read`, `files-write`, `sessions`).
  - **Remote macOS (`transport: ssh`):** Remote Login or Tailscale SSH; enable "Allow full disk access for remote users" for `Documents`/`Desktop`/`Downloads`; `brew install tmux` (`Ssh2Transport` prepends `/opt/homebrew/bin:/usr/local/bin` to `PATH` for remote `tmux`).
  - **Windows (`transport: ssh`):** OpenSSH Server or WSL SSH; SFTP roots use `/C:/Users/...` (backslashes forbidden); omit `exec` and `sessions` on native Windows `cmd.exe` OpenSSH (POSIX `exec` quoting and `tmux` require WSL/POSIX shell).
- **Clients:** Browser/PWA UI (direct `http://<hub-tailnet-ip>:8420` over Tailscale WireGuard) and `@tailnet-console/mcp` stdio server (runs on the hub or any authorized tailnet node pointing `TAILNET_CONSOLE_URL` at the hub).

## Hosting & Connecting Playbooks

- **Local Offline Dev:** `npm run dev` (`TAILNET_CONSOLE_AUTH_MODE=local-dev`, `TAILNET_CONSOLE_SSH_MODE=mock`, backend `http://127.0.0.1:8420`, Vite `http://127.0.0.1:5173`). Never use `local-dev` or `mock` in production.
- **Hosting the hub:** Copy `config/devices.yaml.example` -> `~/.config/tailnet-console/devices.yaml` and `deploy/tailnet-console.env.example` -> `~/.config/tailnet-console/env` (`chmod 0640` on macOS/Linux), run `npm run build`. Leave `TAILNET_CONSOLE_HOST` and `TAILSCALE_LOCALAPI` blank for platform defaults and tailnet-IP discovery with exponential bind retry.
  - **macOS:** `./deploy/launchd/install.sh --dry-run`, then `make launchd-install`. `TAILNET_CONSOLE_CAFFEINATE=1` wraps Node in `caffeinate -i -s`.
  - **Linux workstation:** `make systemd-user-install` so the hub user can read model files in `$HOME`. A dedicated account uses `deploy/systemd/tailnet-console.service` (`ProtectHome=yes`) or `docker-compose.yml` with `TAILSCALE_LOCALAPI=unix`, `TAILSCALE_SOCKET=/var/run/tailscale/tailscaled.sock`, and `network_mode: host`. System and Docker inventories default to read-only; make `DEVICES_CONFIG_PATH` and `PENDING_DEVICES_PATH` writable if enabling runtime enrollment.
  - **Windows:** `deploy/windows/install-task.ps1` registers a logon task. LocalAPI defaults to the Tailscale named pipe. Omit `sessions` on the native Windows hub entry.
- **Connecting / Enrolling a Remote Node:**
  - **Hub-initiated:** Discover peers via `GET /api/tailscale/peers`, then add via `POST /api/devices` (remote `ssh` devices require non-empty `allowedRoots`).
  - **Node self-registration:** Run `./scripts/register-device.sh --hub http://<hub-tailnet-ip>:8420 --user <sshUser> --root "$HOME" [--install-hub-key]` or `POST /api/registrations`. In `tailscale-whois` mode, WhoIs binds the hostname to the caller's `Node.Name` (`403` on mismatch).
  - **Hub-side review & approval:** Run from the hub or another authorized admin node (**self-probe and self-approval fail with `403 SELF_APPROVAL_FORBIDDEN`**). Verify SSH/SFTP/`tmux` with `POST /api/registrations/:hostname/test`, then `POST /api/registrations/:hostname/approve` (`allowedOps` defaults to `['files-read']` unless explicitly expanded) or `DELETE /api/registrations/:hostname`.

## Agentic Usage Definitions & MCP Contract

### Core Definitions

- **Hub:** The host running `@tailnet-console/backend` (`transport: local` for itself, `RoutingTransport` for `ssh` peers).
- **Managed Device / Node (`DeviceSummary`):** Inventory entry keyed by MagicDNS `hostname`, defining `transport` (`local` | `ssh`), `sshUser`/`sshPort`, `tags`, `allowedOps`, and `allowedRoots`.
- **Actor / Identity (`TailscaleIdentity`):** Caller resolved from peer socket `<ip>:<port>` via LocalAPI WhoIs (`loginName`, `nodeName`, `nodeId`, `tags`, `remoteIp`), checked against `auth.allowedUsers`, `auth.allowedTags`, and `auth.allowedNodes` (empty allowlists fail closed with `403 AUTH_POLICY_EMPTY` unless `auth.allowAllTailnetUsers: true`).
- **DeviceOp:** Per-device capability gate: `exec` (argv command), `files-read` (list/read/download), `files-write` (write/upload), `sessions` (list/start/attach/kill `tmux`).
- **`allowedRoots`:** Canonical path prefixes enforced after `fs.realpath()` (`local`) or `sftp.realpath()` (`ssh`); non-empty for all `ssh` devices.
- **Session:** Persistent `tmux` session named `[a-zA-Z0-9._-]` attached over `/api/devices/:device/sessions/:session/ws` (`tmux new -A -s <name>`).
- **Pending Registration (`PendingDeviceRegistration`):** Unapproved remote enrollment record in `PENDING_DEVICES_PATH`, awaiting non-self admin probe/approval.

### MCP Server (`@tailnet-console/mcp`) Usage Rules

- Communicates solely with the backend over `TAILNET_CONSOLE_URL` (default `http://127.0.0.1:8420` for `local-dev`; set `http://<hub-tailnet-ip>:8420` in production).
- **Lifecycle & deployment:** `packages/mcp` is a client-spawned `stdio` subprocess (not a standalone background daemon). Managed remote nodes never need MCP installed; optional remote MCP client nodes only need `@tailnet-console/shared` and `@tailnet-console/mcp` built (`npm run build -w @tailnet-console/shared && npm run build -w @tailnet-console/mcp`, see `MCP_SETUP.md`).
- **Always call `list-devices` first** to discover exact MagicDNS hostnames, `transport`, `allowedOps`, and `allowedRoots`.
- **Tool selection:**
  - `run-command` (`exec`): Stateless `argv: string[]` (never shell strings), structured `exitCode`/`stdout`/`stderr` (1 MiB output cap; backend caps `timeoutMs` at 120s, but the MCP HTTP client aborts at 35s — use `tmux` sessions for longer tasks).
  - `list-files`, `read-file`, `write-file` (`files-read` / `files-write`): Bounded POSIX paths inside `allowedRoots` (read <=10 MiB, write <=25 MiB; `utf8` or `base64`). Prefer these over shell commands for file inspection/editing.
  - `start-session` + `attach-session` (`sessions`): Idempotent persistent `tmux` sessions for long-running (>30s), stateful, or interactive tasks and human handoff. `attach-session` sends optional `input` (include `\n` to execute), captures output for `waitMs` (50–10,000ms, `stripAnsi` default `true`), detaches cleanly without killing `tmux`, and returns `webUrl` + `wsUrl`.
- **Agentic Guardrails:**
  - Treat `403` `allowedOps`/`allowedRoots` denials as hard policy boundaries; report the missing capability/root to the user rather than working around it.
  - Never pass secrets/tokens in `argv` or paths; every allow/deny/error event is logged to `audit.jsonl`.
  - Inventory mutations and registration approvals are not MCP tools; perform them in the Hub UI or via authenticated HTTP calls from a non-self admin device.

### Backend HTTP & WebSocket Endpoint Map

- **Health & Identity:** `GET /api/health`, `GET /api/whoami`
- **Inventory:** `GET /api/devices`, `GET /api/devices/:device`, `POST /api/devices`, `PUT /api/devices/:device`, `DELETE /api/devices/:device`
- **Enrollment:** `GET /api/enrollment/ssh-pubkey`, `GET /api/tailscale/peers`, `GET /api/registrations`, `POST /api/registrations`, `POST /api/registrations/:hostname/test`, `POST /api/registrations/:hostname/approve`, `DELETE /api/registrations/:hostname`
- **Exec & Files:** `POST /api/devices/:device/exec`, `GET /api/devices/:device/files`, `GET /api/devices/:device/files/read`, `GET /api/devices/:device/files/download`, `PUT /api/devices/:device/files/write`, `POST /api/devices/:device/files/upload`
- **Sessions:** `GET /api/devices/:device/sessions`, `POST /api/devices/:device/sessions`, `DELETE /api/devices/:device/sessions/:session`, `WS /api/devices/:device/sessions/:session/ws`

## Non-Negotiable Security Invariants

1. **Never bind `0.0.0.0` or `::` by default.** All binds must pass `validateBindAddress` (`packages/shared/src/security/bind-address.ts`). When the tailnet address is not ready yet, retry with backoff or exit non-zero so the supervisor restarts the process; never fall back to `0.0.0.0`.
2. **Never authenticate solely by HTTP headers or trust client-supplied identities.** Production auth uses Tailscale LocalAPI WhoIs (`packages/backend/src/auth/tailscale-whois.ts` + `localapi-client.ts`), defaulting to `macos-tcp` on macOS (`/Library/Tailscale/ipnport` + `/Library/Tailscale/sameuserproof-<port>` + `Sec-Tailscale: localapi`), `unix` on Linux (`/var/run/tailscale/tailscaled.sock`), and `windows-pipe` on Windows (`\\.\pipe\ProtectedPrefix\Administrators\Tailscale\tailscaled`). It fails closed unless `auth.allowedUsers`, `auth.allowedTags`, `auth.allowedNodes`, or `auth.allowAllTailnetUsers: true` is configured. Additionally enforce `Host`, `Origin`, `Sec-Fetch-Site`, and `Content-Type` checks via `packages/backend/src/auth/request-guard.ts` on all HTTP/WebSocket requests.
3. **Never log, print, return in HTTP errors/audit logs, or commit the `sameuserproof` token.** Read `/Library/Tailscale/sameuserproof-<port>` dynamically at runtime, keep it strictly in memory with short caching, re-read on `401`/`ECONNREFUSED`, strip any secret/Basic-auth string before raising errors, and never embed it in plists, env files, README examples, or tests.
4. **Never query the real Tailscale LocalAPI or `/Library/Tailscale` from tests.** Use ephemeral `127.0.0.1` fake HTTP/Unix servers and temp files in tests.
5. **Never concatenate user input into shell command strings.** `run-command` accepts `argv: string[]`, validates via `validateArgv`, uses `execFile(..., { shell: false })` in `local-transport.ts`, and quotes via `quotePosixArg` / `buildSafePosixCommand` in `ssh2-transport.ts`.
6. **Always validate paths, symlinks, hostnames, and device permissions.** Call `assertDeviceOpAllowed` and `validateRemotePath(..., device.allowedRoots)` (rejecting backslashes). Windows `transport: local` roots are normalized to `/C:/...` in `packages/backend/src/platform/local-paths.ts` before that check, and mapped back to native paths only inside `local-transport.ts`. Resolve both targets and `allowedRoots` with `fs.realpath()`, reject dangling symlinks on write (`lstat` + `O_NOFOLLOW` where the OS provides it), reject hard links and non-regular files on write, read regular files only, sanitize child env/PATH, and surface a platform-specific missing-`tmux` error. In `ssh2-transport.ts`, enforce `.ts.net` + Tailscale destination IP, check `sftp.lstat` before writing, and verify LocalAPI `sshHostKeys` when `SSH_HOST_KEY_CHECKING=strict`. `Host` is limited to the bound address and `transport: local` MagicDNS names (`packages/backend/src/auth/request-guard.ts`).
7. **Keep SSH/SFTP/local-exec strictly inside `packages/backend`.** `packages/mcp` and `packages/frontend` must never import `ssh2` (enforced by `scripts/check-boundaries.mjs`).
8. **Audit every allow, deny, and error event** via `AuditLogger` (`packages/backend/src/audit/audit-logger.ts`), recovering cleanly across transient write failures.
9. **Preserve direct Tailscale peer socket identity (no loopback reverse proxy in `tailscale-whois` mode).** `TailscaleAuthenticator` rejects non-Tailscale source IPs (`403 AUTH_NON_TAILNET_CALLER`), and proxying through the hub's own IP collapses remote caller identities (breaking audit attribution and registration `Node.Name` binding).
10. **Protect enrollment & hub immutability boundaries.** `transport: local` devices are immutable via HTTP API (`devices.yaml` only); `POST /api/registrations` binds strictly to WhoIs `Node.Name` in `tailscale-whois` mode; self-probe/self-approval on `/api/registrations` and self-enrollment on `/api/devices` return `403`; `GET /api/enrollment/ssh-pubkey` must never leak private key data.

## Keeping Context Small for Local 65K-Context Models

When operating with local models (~65K token window), treat context budget as scarce:

1. **Keep files small and focused:** Target under ~150–250 lines per file and one clear responsibility per module. Split large routes, transports, or views before they grow.
2. **Read contracts before implementation:** Start by reading `packages/shared/src/types.ts` and `packages/shared/src/protocol.ts` rather than loading multiple packages at once.
3. **Work in narrow, single-package slices:** Touch one feature or bug at a time (e.g., one backend route + its test, or one UI panel) instead of reading the entire monorepo into one turn.
4. **Never read generated or vendor trees:** Do not load `node_modules/`, `package-lock.json`, `dist/`, `.vite/`, or `*.jsonl` logs into context; use targeted `rg`/`grep` searches and line-ranged reads (`100–150` lines max).
5. **Delegate broad research or parallel checks:** Use fresh-context subagents for multi-file exploration or independent test fixes, returning concise bulleted summaries (file paths, symbols, exact errors) to the main thread.

## Verification Commands

Run inside the repository root:

```bash
npm run typecheck
npm run lint
npm run build
npm test
/usr/bin/plutil -lint deploy/launchd/dev.tailnet-console.agent.plist
./deploy/launchd/install.sh --dry-run
```
