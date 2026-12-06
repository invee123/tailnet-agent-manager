# Scaffold Notes (`tailnet-console`)

## (a) Stack Decisions and Why

- **Single-language TypeScript + Node.js (v22+/v24) npm workspaces monorepo** (`packages/shared`, `packages/backend`, `packages/frontend`, `packages/mcp`):
  - **Shared types & security primitives (`@tailnet-console/shared`):** Keeps API DTOs, WebSocket frame contracts, POSIX path validation, `argv` quoting, session name validation, `allowedOps` enforcement, and `validateBindAddress` in one browser-safe package shared across backend, Vite frontend, and MCP server without schema drift or codegen.
  - **Official MCP TypeScript SDK (`@modelcontextprotocol/sdk`):** First-class support for stdio transport, Zod tool schemas, and `InMemoryTransport` testing while staying strictly decoupled over the backend HTTP/WebSocket API.
  - **No `node-pty` native addon required:** Remote shells run over SSH (`ssh2` `conn.exec("exec tmux new -A -s '...' ", { pty })`), and local macOS PTYs use `/usr/bin/python3` stdlib `pty.openpty()` with a resize pipe, avoiding native C++ addon builds.
  - **Trade-off vs Go (`tsnet` + `golang.org/x/crypto/ssh` + `github.com/pkg/sftp`):** Go's `tsnet` embeds a standalone Tailscale node into one static binary with direct `SSH_HostKeys` access. This Node design uses the host's Tailscale daemon/app LocalAPI (`macos-tcp` on macOS, `unix` socket on Linux) for WhoIs identity and MagicDNS routing, keeping one uniform TypeScript codebase.

## (b) Verified vs Not Verified (Initial Scaffold)

- `npm install`, `npm run lint`, `npm run build`, `node --check`: passed.
- `packages/shared/test/security.test.ts` (**9/9**), `packages/backend/test/server.test.ts` + `packages/mcp/test/mcp.test.ts` (**6/6**): passed using ephemeral `127.0.0.1:0` with `local-dev` auth and `mock` SSH.
- Not verified offline: live `ssh2` connections against real Tailscale SSH / OpenSSH targets, live `tailscaled` Unix socket queries, interactive browser rendering, and Linux `Dockerfile` / `systemd` runs.

## (c) Stubbed / TODO

1. **SSH Host Key Pinning (`SSH_HOST_KEY_CHECKING`):** `strict` verifies the peer key against Tailscale LocalAPI `/localapi/v0/status` `sshHostKeys` (SHA-256) in `packages/backend/src/ssh/ssh2-transport.ts`. The code default remains `disabled-tailscale` (`hostVerifier: () => true`) because Tailscale WireGuard already authenticates the peer; `deploy/tailnet-console.env.example` opts into `strict`.
2. **Tailscale SSH Check-Mode Prompts:** Interactive Tailscale SSH check-mode re-authentication URLs/banners are not yet forwarded to the frontend UI or MCP responses.
3. **Offline Dev/Test Modes:** `TAILNET_CONSOLE_AUTH_MODE=local-dev` (loopback-only bypass) and `TAILNET_CONSOLE_SSH_MODE=mock` (in-memory filesystem + simulated `tmux` PTY) are dev/test stubs and must remain disabled in production deployments.
4. **Optional `tsnet` Standalone Node:** No embedded `tsnet` binary exists; Docker Compose provides a commented Tailscale sidecar alternative on Linux if host networking / host `tailscaled.sock` is unavailable.
5. **Additional SFTP Operations:** Directory listing, reading/editing UTF-8 text, binary upload, and raw download are implemented; `mkdir`, `rename`, and guarded delete can be added later as needed.

---

## Revision 2: macOS Hub & Open-Source Generalization

### What Changed
- **Host architecture & configurability:** Retargeted to use a macOS hub (`transport: local`) managing Linux, Windows, and macOS tailnet devices (`transport: ssh`), with all home paths, LaunchAgent labels, Node paths, Tailscale host IPs, and device inventories configurable via env vars (`~/` expansion supported) and `devices.yaml`.
- **Standalone Tailscale.app LocalAPI auth (`macos-tcp` + `unix`):** Added `packages/backend/src/auth/localapi-client.ts` and updated `packages/backend/src/auth/tailscale-whois.ts` and `packages/backend/src/config/env.ts` (`TAILSCALE_LOCALAPI=macos-tcp` default on `darwin`, `unix` default on Linux; overrides `TAILSCALE_LOCALAPI_PORT` and `TAILSCALE_LOCALAPI_PROOF_FILE`). Discovers loopback port from `/Library/Tailscale/ipnport`, reads `/Library/Tailscale/sameuserproof-<port>`, sends `Sec-Tailscale: localapi` + HTTP Basic `:<token>`, caches briefly (5s TTL), retries once on `401` / `ECONNREFUSED` with credential re-discovery, strips any token/Basic-auth string from errors, and adds `os.networkInterfaces()` fallback to `discoverLocalTailscaleIp`.
- **Early-boot bind retry:** Added `startBackendWithBindRetry` in `packages/backend/src/index.ts` so `EADDRNOTAVAIL` or missing `utun` IP retries with exponential backoff (`TAILNET_CONSOLE_BIND_RETRIES`, `TAILNET_CONSOLE_BIND_RETRY_MS`) and exits non-zero if still unavailable so `launchd` `KeepAlive` restarts it (never falls back to `0.0.0.0`).
- **Local transport & PTY bridge (`transport: local`):** Updated `DeviceSummary` in `packages/shared/src/types.ts` and `parseDevicesInventoryYaml` in `packages/backend/src/config/devices.ts` (`transport: 'ssh' | 'local'`, optional `sshUser`/`sshPort` for `local`, `~/` root expansion for `local`). Implemented `packages/backend/src/ssh/local-transport.ts`, `packages/backend/src/ssh/local-pty.ts`, and `RoutingTransport` in `packages/backend/src/ssh/transport.ts`. Uses `child_process.execFile(..., { shell: false })` with argv arrays, `fs.realpath` + `lstat`/`O_NOFOLLOW` symlink-escape checks, explicit `TMUX_NOT_FOUND` (`503`, ``tmux not found; install with `brew install tmux` ``), and macOS `/usr/bin/python3` stdlib `pty.openpty()` + fd-3 `TIOCSWINSZ` resize bridge (avoiding `node-pty` native compilation and BSD `/usr/bin/script`'s `tcgetattr/ioctl: Operation not supported on socket` failure under piped stdin).
- **Portable macOS LaunchAgent & secondary Linux options:** Added `deploy/launchd/dev.tailnet-console.agent.plist`, `start-tailnet-console.sh` (safe env-file loader + optional `TAILNET_CONSOLE_CAFFEINATE=1`), `install.sh` (`--dry-run`, `--label`, `--node`, `--env-file`, root refusal, `plutil -lint`, `launchctl bootstrap gui/$(id -u)`), `uninstall.sh`, and `Makefile` targets (`launchd-install`, `launchd-uninstall`).

### Verified vs Not Verified
- **Verified locally:**
  - `npm run lint` (`tsc --noEmit` on `shared`, `backend`, `mcp`, `frontend` + `scripts/check-boundaries.mjs`): passed.
  - `npm run build`: compiled all 3 TypeScript packages and Vite frontend bundle.
  - `/usr/bin/plutil -lint deploy/launchd/dev.tailnet-console.agent.plist`, `bash -n`/`sh -n` on launchd scripts, `./deploy/launchd/install.sh --dry-run`, and `./deploy/launchd/uninstall.sh --dry-run`: all passed without modifying `~/Library/LaunchAgents`.
  - Full test suite (`npx tsx --test packages/shared/test/*.test.ts packages/backend/test/*.test.ts packages/mcp/test/*.test.ts`): **all tests passing** using fake LocalAPI HTTP/Unix servers and temp dirs.
- **Not verified in this environment:**
  - Live `/Library/Tailscale/ipnport` + `sameuserproof-<port>` queries against standalone `Tailscale.app` or real tailnet IP binding.
  - Real `install.sh` / `launchctl bootstrap` execution (only `--dry-run` and `plutil -lint` were run).
  - Live local `tmux` session creation/attach (`tmux` requires `brew install tmux` on macOS).
  - Live `ssh2` connections to remote Linux, Windows, or macOS hosts, interactive browser UI testing, or `pmset` sleep testing.

## Revision 3: Hub and MCP on the local-model host

The hub is no longer documented as a Mac with Linux as an optional extra. macOS, Linux, and Windows can each run the backend and the MCP server beside a local model.

- LocalAPI defaults are `macos-tcp` (macOS), `unix` (Linux), and `windows-pipe` (Windows named pipe, no `sameuserproof`).
- Windows `transport: local` roots normalize to `/C:/...` before path validation and map back to native paths only inside `LocalTransport`.
- Local `tmux` sessions stay POSIX (`python3` PTY). Native Windows hubs support `exec` and files and return `503` for a local PTY.
- Supervisors: existing launchd, Linux user systemd (`deploy/systemd/install-user.sh`) so `$HOME` model files are visible, and a Windows logon task (`deploy/windows`).
