# AGENTS.md — Coding Agent Conventions

## Workspace Layout

- `packages/shared`: Pure TypeScript contracts, WebSocket frame schemas, and security primitives. **Zero `node:*` imports** (bundled by Vite in the browser).
- `packages/backend`: HTTP/WebSocket daemon (`http`, `ws`, `ssh2`, `yaml`), Tailscale LocalAPI WhoIs auth (`macos-tcp` + `unix`), `LocalTransport` + `Ssh2Transport` (`RoutingTransport`), JSONL audit log, and static asset serving.
- `packages/frontend`: Browser UI (`@xterm/xterm`, `@xterm/addon-fit`, Vite). No direct SSH or local-exec logic.
- `packages/mcp`: Stdio MCP server (`@modelcontextprotocol/sdk`, `zod`, `ws`) calling **only** the backend HTTP/WebSocket API.
- `deploy/launchd`: Primary macOS LaunchAgent (`dev.tailnet-console.agent.plist`, `install.sh`, `uninstall.sh`, `start-tailnet-console.sh`).
- `config/devices.yaml.example`: Tracked sample inventory. Never commit real `config/devices.yaml`.

## Non-Negotiable Security Invariants

1. **Never bind `0.0.0.0` or `::` by default.** All binds must pass `validateBindAddress` (`packages/shared/src/security/bind-address.ts`). When the Tailscale `utun` interface is not ready yet, retry with backoff or exit non-zero for `launchd` `KeepAlive`; never fall back to `0.0.0.0`.
2. **Never authenticate solely by HTTP headers or trust client-supplied identities.** Production auth uses Tailscale LocalAPI WhoIs (`packages/backend/src/auth/tailscale-whois.ts` + `localapi-client.ts`), defaulting to `macos-tcp` on macOS (`/Library/Tailscale/ipnport` + `/Library/Tailscale/sameuserproof-<port>` + `Sec-Tailscale: localapi`) and `unix` on Linux (`/var/run/tailscale/tailscaled.sock`).
3. **Never log, print, return in HTTP errors/audit logs, or commit the `sameuserproof` token.** Read `/Library/Tailscale/sameuserproof-<port>` dynamically at runtime, keep it strictly in memory with short caching, re-read on `401`/`ECONNREFUSED`, strip any secret/Basic-auth string before raising errors, and never embed it in plists, env files, README examples, or tests.
4. **Never query the real Tailscale LocalAPI or `/Library/Tailscale` from tests.** Use ephemeral `127.0.0.1` fake HTTP/Unix servers and temp files in tests.
5. **Never concatenate user input into shell command strings.** `run-command` accepts `argv: string[]`, validates via `validateArgv`, uses `execFile(..., { shell: false })` in `local-transport.ts`, and quotes via `quotePosixArg` / `buildSafePosixCommand` in `ssh2-transport.ts`.
6. **Always validate paths, symlinks, and device permissions.** Call `assertDeviceOpAllowed` and `validateRemotePath(..., device.allowedRoots)`. In `local-transport.ts`, resolve both targets and `allowedRoots` with `fs.realpath()`, reject dangling symlinks on write (`lstat` + `O_NOFOLLOW`), and surface a clear missing-`tmux` error (`brew install tmux`) without crashing.
7. **Keep SSH/SFTP/local-exec strictly inside `packages/backend`.** `packages/mcp` and `packages/frontend` must never import `ssh2` (enforced by `scripts/check-boundaries.mjs`).
8. **Audit every allow, deny, and error event** via `AuditLogger` (`packages/backend/src/audit/audit-logger.ts`).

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
