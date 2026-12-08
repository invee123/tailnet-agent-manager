# AGENTS.md — Coding & Operator Agent Conventions

## Workspace Layout

- `packages/shared`: Pure TypeScript contracts, WebSocket frame schemas, and security primitives. **Zero `node:*` imports** (bundled by Vite in the browser).
- `packages/backend`: HTTP/WebSocket daemon (`http`, `ws`, `ssh2`, `yaml`), Tailscale LocalAPI WhoIs auth (`macos-tcp`, `unix`, `windows-pipe`), `RoutingTransport` (`LocalTransport` + pooled `Ssh2Transport` with `ssh-hostkey` + `sftp-ops`), JSONL audit log, and static asset serving.
- `packages/frontend`: Vanilla TS + Vite PWA UI (`@xterm/xterm`, `@xterm/addon-fit`, `dom.ts`, `device-intake-view` split into `intake-pending-list` + `intake-device-form`, `last-session-store`). Zero SSH/local-exec logic.
- `packages/mcp`: Client-spawned stdio MCP server (`@modelcontextprotocol/sdk`, `zod`, `ws`) calling **only** the backend HTTP/WS API (`TAILNET_CONSOLE_URL`).
- `deploy/{launchd,systemd,windows}`, `scripts/{register-device.sh,check-boundaries.mjs,dev.mjs}`, `config/devices.yaml.example` (never commit real `config/devices.yaml`).
- Hosting, platform enrollment, and MCP client guides live in `README.md`, `MCP_SETUP.md`, and `SECURITY.md`.

## Architecture & Agentic MCP Contract

- **Hub (`transport: local`)** runs `@tailnet-console/backend` bound to its Tailscale IP (`8420`; `127.0.0.1` only in `local-dev` + `mock`). Local config is immutable via HTTP API (edit `devices.yaml`).
- **Managed Nodes (`transport: ssh`)** are keyed by MagicDNS `<node>.<tailnet>.ts.net` with non-empty `allowedRoots`. Auth order: `'none'` (Tailscale SSH) → `SSH_AUTH_SOCK` → `SSH_PRIVATE_KEY_PATH`.
- **MCP Workflow (`@tailnet-console/mcp`):**
  1. Call `list-devices` first to get exact MagicDNS hostnames, `transport`, `sessionMode` (`tmux` vs `powershell`), `allowedOps` (`exec`, `files-read`, `files-write`, `sessions`), and `allowedRoots`.
  2. `run-command` (`exec`): `argv: string[]` only (never shell strings); 1 MiB output cap; backend caps `timeoutMs` at 120s, MCP HTTP aborts at 35s (use `tmux` for longer jobs).
  3. `list-files` / `read-file` / `write-file`: POSIX paths inside `allowedRoots` (read ≤10 MiB, write ≤25 MiB); prefer over `run-command` for file ops.
  4. `start-session` + `attach-session` (`sessions`): On `sessionMode: tmux` devices, creates persistent `tmux` sessions over WS (`waitMs` 50–10,000ms, `stripAnsi` default `true`) and detaches without killing `tmux`. On `sessionMode: powershell` devices, `start-session` returns `409 SESSION_MODE_EPHEMERAL` and `attach-session` streams a live ephemeral PowerShell shell (`persistent: false`).
  5. **Guardrails:** Treat `403` `allowedOps`/`allowedRoots` denials as hard policy boundaries. Never pass secrets in `argv` or paths. Inventory/enrollment mutations are HTTP-only from a non-self admin node (`403 SELF_APPROVAL_FORBIDDEN` on self-probe/self-approve).

### Backend Endpoint Map

- Health/Identity: `GET /api/health`, `GET /api/whoami`
- Inventory: `GET /api/devices`, `GET /api/devices/:device`, `POST /api/devices`, `PUT /api/devices/:device`, `DELETE /api/devices/:device`
- Enrollment: `GET /api/enrollment/ssh-pubkey`, `GET /api/tailscale/peers`, `POST /api/tailscale/peers/:hostname/discover`, `GET/POST /api/registrations`, `POST /api/registrations/:hostname/test`, `POST /api/registrations/:hostname/approve`, `DELETE /api/registrations/:hostname`
- Exec/Files: `POST /api/devices/:device/exec`, `GET /api/devices/:device/files`, `GET /api/devices/:device/files/read`, `GET /api/devices/:device/files/download`, `PUT /api/devices/:device/files/write`, `POST /api/devices/:device/files/upload`
- Sessions: `GET/POST /api/devices/:device/sessions`, `DELETE /api/devices/:device/sessions/:session`, `WS /api/devices/:device/sessions/:session/ws`

## Non-Negotiable Security Invariants

1. **Never bind `0.0.0.0` or `::` by default.** Every bind must pass `validateBindAddress` (`packages/shared/src/security/bind-address.ts`). Retry or exit non-zero on missing tailnet IP; never fall back to `0.0.0.0`.
2. **Never trust client headers alone.** Production auth uses Tailscale LocalAPI WhoIs (`macos-tcp`, `unix`, `windows-pipe`) and fails closed (`403 AUTH_POLICY_EMPTY`) unless `auth.allowedUsers`, `allowedTags`, `allowedNodes`, or `allowAllTailnetUsers: true` is set. Enforce `Host`, `Origin`, `Sec-Fetch-Site`, and `Content-Type` via `request-guard.ts`.
3. **Never log, return, or commit `sameuserproof`.** Read `/Library/Tailscale/sameuserproof-<port>` dynamically in memory (short TTL, re-read on `401`/`ECONNREFUSED`), redact via `sanitizeSecret` before throwing, and never embed it in configs or tests.
4. **Never query real Tailscale LocalAPI or `/Library/Tailscale` from tests.** Use ephemeral `127.0.0.1` fake servers and temp dirs.
5. **Never concatenate user input into shell strings.** Validate `argv` via `validateArgv`; execute with `{ shell: false }` locally and `quotePosixArg` / `buildSafePosixCommand` over SSH.
6. **Always validate paths, symlinks, hostnames, and permissions.** Enforce `assertDeviceOpAllowed` and `validateRemotePath` (no backslashes; Windows local roots normalize to `/C:/...` in `platform/local-paths.ts`). Resolve `realpath`, reject dangling symlinks/hardlinks/non-regular files on write, read regular files only, sanitize child env/`PATH`, enforce `.ts.net` + Tailscale IP, and verify `sshHostKeys` when `SSH_HOST_KEY_CHECKING=strict`.
7. **Keep SSH/SFTP/local-exec strictly inside `packages/backend`.** Enforced by `scripts/check-boundaries.mjs`.
8. **Audit every allow, deny, and error event** via `AuditLogger` (`audit-logger.ts`).
9. **Preserve direct Tailscale peer socket identity.** Never place a loopback reverse proxy in front of `tailscale-whois` mode (`403 AUTH_NON_TAILNET_CALLER`).
10. **Protect enrollment & hub immutability.** `transport: local` is editable in `devices.yaml` only; `POST /api/registrations` binds to WhoIs `Node.Name`; self-probe/self-approval/self-enrollment return `403`; `ssh-pubkey` never leaks private keys.

## Small-Context Rules & Verification

- Keep modules focused (~150–250 lines); read `packages/shared/src/types.ts` and `protocol.ts` before cross-package edits; never load `node_modules/`, `dist/`, `package-lock.json`, or `*.jsonl` logs; use `rg` + ranged `read_file` and delegate multi-file scans to subagents.
- Verify from repo root:
  ```bash
  npm run typecheck && npm run lint && npm run build && npm test
  /usr/bin/plutil -lint deploy/launchd/dev.tailnet-console.agent.plist && ./deploy/launchd/install.sh --dry-run
  ```
