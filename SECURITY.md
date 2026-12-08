# Security Policy & Threat Model

## Reporting a Vulnerability

If you discover a security vulnerability in Tailnet Console, please **do not** open a public GitHub issue with exploit details. Instead, report it privately via GitHub Security Advisories for this repository and include:

- Affected component (`shared`, `backend`, `frontend`, `mcp`, or deployment scripts)
- Steps to reproduce or proof-of-concept
- Potential impact and suggested remediation

---

## Trust Model & Mandatory Operator Controls

Tailnet Console is a remote-execution and file-management control plane. Operators must enforce the following boundaries in production:

### 1. Mandatory Tailscale ACLs for Port `8420`

Tailnet Console authenticates callers via Tailscale LocalAPI `/localapi/v0/whois` (`user` login, `nodeName`, and `tags`). Because any device on your tailnet owned by an allowed user can reach the hub unless restricted by Tailscale ACLs, **you must restrict TCP port `8420` on the hub exclusively to trusted admin devices / `auth.allowedNodes` / `auth.allowedTags`**:

- Never allow untrusted or managed-only nodes to reach the hub on port `8420` if they share the same `UserProfile.LoginName`.
- In `devices.yaml`, configure `auth.allowedUsers`, `auth.allowedTags`, and/or `auth.allowedNodes` explicitly. Production authentication **fails closed** (`403 AUTH_POLICY_EMPTY`) if all three allowlists are empty unless `auth.allowAllTailnetUsers: true` is explicitly set.

### 2. CSRF, CSWSH, and DNS-Rebinding Defenses

- Every HTTP and WebSocket request validates `Host` against the bound address or the hub's own MagicDNS name (`transport: local` in `devices.yaml`). Other `.ts.net` names are rejected. Loopback is accepted only in `local-dev`.
- Cross-site browser requests (`Sec-Fetch-Site` other than `same-origin`/`none`, or mismatched/null `Origin`) are rejected with `403`, except safe top-level `GET` document navigations (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`) to the UI (`/api/*`, WebSocket upgrades, subresources, and non-`GET` requests remain strictly blocked).
- JSON endpoints require `Content-Type: application/json` (`415` otherwise); raw file uploads require `Content-Type: application/octet-stream`.
- Static assets and JSON responses include `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and strict `Content-Security-Policy` (`frame-ancestors 'none'`, `connect-src 'self'`).

### 3. SSH & SFTP Boundaries (`transport: ssh`)

- Remote `ssh` device hostnames are restricted to `.ts.net` MagicDNS hostnames, and `Ssh2Transport` verifies that DNS resolves to a Tailscale IP (`100.64.0.0/10` or `fd7a:115c:a1e0::/48`) before connecting.
- Set `SSH_HOST_KEY_CHECKING=strict` to verify remote SSH host keys against Tailscale LocalAPI `/localapi/v0/status` (`sshHostKeys`, the JSON name for `SSH_HostKeys`) using SHA-256 timing-safe comparison. Because `sshHostKeys` is only populated for peers running Tailscale SSH, use `disabled-tailscale` when targeting OpenSSH-only peers (such as Windows OpenSSH Server or macOS Remote Login without Tailscale SSH). The process default is `disabled-tailscale`; the example env file sets `strict`.
- SFTP writes inspect `lstat` before opening write streams and reject dangling or outside-root symlinks (`403 PATH_OUTSIDE_ROOT`).
- **Windows OpenSSH caveat:** `Ssh2Transport.exec` uses POSIX single-quote escaping (`cd -- '...' && exec '...'`). Only enable `exec` (`run-command`) for Windows targets configured with a POSIX default shell (such as WSL or bash); omit `exec` when targeting native Windows `cmd.exe` OpenSSH unless the node is upgraded to WSL/POSIX. Sessions remain available on native Windows OpenSSH via `sessionMode: powershell`, which launches the hardcoded constant command `powershell.exe -NoLogo` over an SSH PTY for a live ephemeral terminal. Because that command is a backend constant with no user input concatenated into any shell string, the PowerShell session mode does not widen the shell-injection surface; only `exec` (with caller-supplied `argv`) is POSIX-shell-dependent.

### 4. Local Hub Execution (`transport: local`) & `sameuserproof` Hygiene

- `LocalTransport` executes commands via `child_process.execFile(..., { shell: false })`, strips backend secrets/config env vars via a strict environment allowlist, resolves `tmux`/`python3` from trusted system paths before `~/.local/bin` on POSIX, and reads regular files only (`O_RDONLY` plus `O_NOFOLLOW` where the OS provides it, rejecting FIFOs/devices).
- `LocalTransport` denies file API reads and writes (`403 PROTECTED_CONTROL_PLANE_PATH`) targeting the hub's own control-plane files (`devices.yaml`, `env`, `pending-devices.json`, `audit.jsonl`, `SSH_PRIVATE_KEY_PATH`, and `TAILSCALE_LOCALAPI_DIR` / `sameuserproof-*`), even when those paths sit inside `allowedRoots`.
- On macOS, `/Library/Tailscale/sameuserproof-<port>` is read strictly in memory at runtime, cached briefly (5s TTL), and redacted from errors, HTTP responses, and `audit.jsonl`. Never place `sameuserproof` tokens in env files, plists, or bug reports.
- On Windows the hub authenticates to Tailscale over the service named pipe (`\\.\pipe\ProtectedPrefix\Administrators\Tailscale\tailscaled`). That pipe is trusted because only Administrators can create pipes under `ProtectedPrefix\Administrators`. There is no `sameuserproof` file. Native Windows hubs do not allocate a local PTY; `sessions` stays a POSIX capability.
- Windows local `allowedRoots` may be written as `~/` or `C:\Users\...`. Inventory stores `/C:/...` so the shared path validator can keep rejecting raw backslashes on the API and SSH boundary. `LocalTransport` maps that form back to a native path only when calling `fs`.
- Never run `TAILNET_CONSOLE_AUTH_MODE=local-dev` or `TAILNET_CONSOLE_SSH_MODE=mock` in production.
