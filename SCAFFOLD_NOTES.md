# Architecture & Scaffold Notes (`tailnet-console`)

## Stack Decisions

- **Single-language TypeScript + Node.js (>=22) npm workspaces monorepo** (`shared`, `backend`, `frontend`, `mcp`):
  - `@tailnet-console/shared` holds browser-safe DTOs, WS frame schemas, and security primitives (zero `node:*` imports).
  - `@modelcontextprotocol/sdk` powers the stdio MCP server (`packages/mcp`), strictly decoupled over the backend HTTP/WS API.
  - **No `node-pty` native addon:** Remote PTYs use `ssh2` (`exec tmux new -A -s ...`), and local macOS/Linux PTYs use `python3` stdlib `pty.openpty()` with an fd-3 `TIOCSWINSZ` resize pipe (`packages/backend/src/ssh/local-pty-script.ts`).
  - **Cross-platform Hub LocalAPI:** Defaults to `macos-tcp` (`/Library/Tailscale/ipnport` + `sameuserproof-<port>`), `unix` (`/var/run/tailscale/tailscaled.sock`), and `windows-pipe` (`\\.\pipe\ProtectedPrefix\Administrators\Tailscale\tailscaled`). Windows `transport: local` roots normalize to `/C:/...` before `validateRemotePath` and return `503` for local PTYs.

## Known Stubs / Future Work

1. **SSH Host Key Pinning (`SSH_HOST_KEY_CHECKING`):** `strict` verifies peer keys against LocalAPI `sshHostKeys` (SHA-256). Code default remains `disabled-tailscale` (`deploy/tailnet-console.env.example` opts into `strict`).
2. **Tailscale SSH Check-Mode Prompts:** Interactive check-mode auth URLs/banners are not yet forwarded to the UI or MCP responses.
3. **Dev/Test Stubs:** `TAILNET_CONSOLE_AUTH_MODE=local-dev` and `TAILNET_CONSOLE_SSH_MODE=mock` are strictly for offline development/testing.
4. **Additional SFTP Ops:** `mkdir`, `rename`, and guarded delete can be added later if needed.
