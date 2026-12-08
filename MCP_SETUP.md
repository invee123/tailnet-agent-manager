# MCP Setup Guide (`tailnet-console`)

This guide covers **both** supported MCP topologies for `tailnet-console`:

1. **Hub-only MCP:** Run the backend and the MCP server on the machine that runs the local model. That hub can be macOS, Linux, or Windows. The local model manages every connected Tailscale device through the hub. Managed remote nodes do not need this repo or an MCP server installed.
2. **Client-node MCP:** Run `@tailnet-console/mcp` on another authorized tailnet device (macOS, Linux, or Windows) so a local model there can call the hub without holding SSH keys, `devices.yaml`, or a backend daemon.

---

## Overview & Topologies

```text
  [Hub-Only MCP]                                [Optional Client-Node MCP]
  Local Model / Agent on Hub                    Agent / Local Model on Remote Node
         │  MCP (stdio)                                │  MCP (stdio)
         ▼                                             ▼
  [packages/mcp on Hub]                         [packages/mcp on Client Node]
         │  HTTP / WS                                  │  Direct Tailscale WireGuard
         │  (TAILNET_CONSOLE_URL)                      │  (http://<hub-tailnet-ip>:8420)
         └──────────────────────┬──────────────────────┘
                                ▼
             [packages/backend on Hub (100.x.y.z:8420)]
               Auth: Tailscale LocalAPI WhoIs + allowedOps + allowedRoots + audit.jsonl
                    │                                   │
       transport: local                            transport: ssh
                    ▼                                   ▼
            [macOS / Linux / Windows Hub]   [Managed Remote Nodes]
                                            (Linux / Windows / macOS — SSH/SFTP only; no MCP)
```

### Role Comparison

| Role | Needs Repo Built | Runs Backend Daemon | Runs `packages/mcp` | Needs SSH Keys / `devices.yaml` |
| --- | --- | --- | --- | --- |
| **Hub** | Full workspace (`npm run build`) | Yes (launchd, systemd, Docker, or a Windows logon task) | Yes, beside the local model | Yes |
| **Managed Remote Node** | No | No | No | No (only Tailscale SSH / OpenSSH + SFTP + optional `tmux`) |
| **Optional MCP Client Node** | `@tailnet-console/shared` + `@tailnet-console/mcp` only | No | Yes (spawned by the client's agent) | No |

### How the `stdio` Lifecycle Works

- **`packages/backend` is the always-on daemon.** It stays running in the background (launchd, systemd, Docker, or a Windows logon task), holds `devices.yaml`, authenticates callers via Tailscale LocalAPI WhoIs, enforces `allowedOps` and `allowedRoots`, executes local/SSH operations, and writes `audit.jsonl`.
- **`packages/mcp` is a `stdio` subprocess, not a standalone daemon.** You do not start it manually in the background. Instead, your local-model client or coding harness automatically spawns `node /path/to/tailnet-agent-manager/packages/mcp/dist/index.js` when a session starts and communicates over stdin/stdout, forwarding tool calls over HTTP/WebSocket to `TAILNET_CONSOLE_URL`.
- **Streamable HTTP clients:** If your local-model runtime only supports **Streamable HTTP** MCP (instead of `stdio` MCP), place a `stdio`-to-HTTP MCP bridge in front of `packages/mcp` or expose an HTTP MCP transport on the hub.

---

## Part 1 — Hub Backend Setup (Required for Both Topologies)

### 1. Build & Verify the Workspace on the Hub

Run from `/path/to/tailnet-agent-manager`:

```bash
npm install
npm run build
node packages/mcp/dist/index.js < /dev/null
```

In Windows PowerShell, run `"" | node packages/mcp/dist/index.js` for the smoke test.

Install `tmux` only if this hub should serve local `sessions` (macOS: `brew install tmux`; Linux: the distro package, for example `sudo apt install tmux`). Native Windows hubs support `exec` and files, not local `tmux` sessions.

Expected output from the smoke test:

```text
[tailnet-console-mcp] stdio server ready
```

### Production hub (macOS, Linux, or Windows)

1. Create the config directory and copy the example files. On macOS and Linux, `chmod 0640` the env file and inventory. On Windows, use `%USERPROFILE%\.config\tailnet-console`.

```bash
mkdir -p ~/.config/tailnet-console ~/.local/state/tailnet-console
cp config/devices.yaml.example ~/.config/tailnet-console/devices.yaml
cp deploy/tailnet-console.env.example ~/.config/tailnet-console/env
```

2. Inspect the hub's Tailscale IPv4 and MagicDNS hostnames (`tailscale ip -4` and `tailscale status`).

3. Edit `devices.yaml`:
   - Replace the example MagicDNS hostnames with names from `tailscale status`.
   - Set `transport: local` on the hub itself and `transport: ssh` (with non-empty `allowedRoots`) on managed remote nodes.
   - Set `auth.allowedUsers` to your Tailscale login email(s). An empty policy fails closed unless `auth.allowAllTailnetUsers: true`.

4. Review the env file:
   - Leave `TAILNET_CONSOLE_HOST` blank to discover the Tailscale IP, or pin `100.x.y.z`.
   - Leave `TAILSCALE_LOCALAPI` unset so the hub uses `macos-tcp`, `unix`, or `windows-pipe` for this operating system.
   - Keep `TAILNET_CONSOLE_AUTH_MODE=tailscale-whois` and `TAILNET_CONSOLE_SSH_MODE=ssh2`.

5. Install a supervisor for this operating system:

```bash
# macOS
./deploy/launchd/install.sh --dry-run
make launchd-install

# Linux workstation (local models under $HOME)
./deploy/systemd/install-user.sh --dry-run
make systemd-user-install
```

```powershell
# Windows (starts at logon)
powershell -NoProfile -ExecutionPolicy Bypass -File .\deploy\windows\install-task.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File .\deploy\windows\install-task.ps1
```

A Linux service account or container can use [deploy/systemd/tailnet-console.service](deploy/systemd/tailnet-console.service) or [docker-compose.yml](docker-compose.yml) with `TAILSCALE_LOCALAPI=unix` and `TAILSCALE_SOCKET=/var/run/tailscale/tailscaled.sock`.

**Security invariants (do not skip):**
- Never bind `0.0.0.0` or `::`.
- Never use `TAILNET_CONSOLE_AUTH_MODE=local-dev` or `TAILNET_CONSOLE_SSH_MODE=mock` in production.
- Never copy `/Library/Tailscale/sameuserproof-*` tokens into env files, plists, or configs. On macOS the backend reads that proof token at runtime. Linux and Windows do not use that file.

### Local mock/dev testing (development only)

```bash
npm run dev
```

This starts the backend in `local-dev` + `mock` mode on `http://127.0.0.1:8420` (loopback-only, no real Tailscale or SSH connections).

---

## Part 2 — Running MCP on the Hub (Hub-Only Setup)

Register `tailnet-console` in your hub client's MCP configuration. Replace `<hub-tailnet-ip>` with your hub's `100.x.y.z` Tailscale IP (or use `127.0.0.1` **only** when running `npm run dev` in `local-dev` mode):

```json
{
  "mcpServers": {
    "tailnet-console": {
      "command": "node",
      "args": [
        "/path/to/tailnet-agent-manager/packages/mcp/dist/index.js"
      ],
      "env": {
        "TAILNET_CONSOLE_URL": "http://<hub-tailnet-ip>:8420"
      }
    }
  }
}
```

Where to paste this:
- **Antigravity:** `~/.gemini/config/mcp_config.json`
- **Other `stdio`-capable clients** (LM Studio, Cline, Continue, OpenCode, Claude Desktop/Code, etc.): add the `tailnet-console` block to that client's `mcpServers` JSON config.

---

## Part 3 — Running MCP on Remote Client Nodes (Optional)

Use this topology if you want an AI agent or local model running on **another** Tailscale machine (a laptop, Linux workstation, or Windows PC) to interact with the hub's managed devices without placing SSH keys, `devices.yaml`, or a backend daemon on that client machine.

The hub backend authenticates every incoming HTTP/WebSocket call against Tailscale LocalAPI WhoIs, enforces `auth.allowedUsers`, `auth.allowedTags`, and `auth.allowedNodes` along with per-device `allowedOps` / `allowedRoots`, and records the remote caller's Tailscale identity in `audit.jsonl`.

### 1. Prerequisites on the Remote Client Node

- **Node.js >= 22** installed on the client node.
- **Tailscale** running and connected to the same tailnet as the hub.
- **Hub policy allows the caller:** The user, tags, and node in `devices.yaml` (`auth.allowedUsers`, `auth.allowedTags`, `auth.allowedNodes`) permit the client node's Tailscale identity.
- **Tailscale ACLs:** Allow TCP port `8420` (or your configured `TAILNET_CONSOLE_PORT`) from the client node to the hub's Tailscale IP.

### 2. Minimal Client-Node Build (No Backend, SSH, or `tmux` Needed)

Clone the repo and build only `@tailnet-console/shared` and `@tailnet-console/mcp`:

```bash
git clone https://github.com/invee123/tailnet-agent-manager.git
cd tailnet-agent-manager
npm install
npm run build -w @tailnet-console/shared
npm run build -w @tailnet-console/mcp
node packages/mcp/dist/index.js < /dev/null
```

### 3. Verify Direct Tailnet Auth to the Hub

From the client node, confirm that the hub recognizes your Tailscale identity and lists devices:

```bash
curl -fsS http://<hub-tailnet-ip>:8420/api/whoami
curl -fsS http://<hub-tailnet-ip>:8420/api/devices
```

### 4. Register `tailnet-console` in the Client Node's MCP Config

#### macOS / Linux Client Node

```json
{
  "mcpServers": {
    "tailnet-console": {
      "command": "node",
      "args": [
        "/path/to/tailnet-agent-manager/packages/mcp/dist/index.js"
      ],
      "env": {
        "TAILNET_CONSOLE_URL": "http://<hub-tailnet-ip>:8420"
      }
    }
  }
}
```

#### Windows Client Node

```json
{
  "mcpServers": {
    "tailnet-console": {
      "command": "node",
      "args": [
        "C:\\path\\to\\tailnet-agent-manager\\packages\\mcp\\dist\\index.js"
      ],
      "env": {
        "TAILNET_CONSOLE_URL": "http://<hub-tailnet-ip>:8420"
      }
    }
  }
}
```

### Important Networking & Policy Rules for Client Nodes

- **Connect directly over Tailscale WireGuard—never proxy:** Do **not** tunnel `8420` over `ssh -L 8420:127.0.0.1:8420` or route through a loopback reverse proxy. The hub validates the peer socket `<ip>:<port>` via Tailscale LocalAPI WhoIs: non-Tailscale source IPs are rejected (`403 AUTH_NON_TAILNET_CALLER`), and proxying through the hub's own IP collapses remote caller identities in `audit.jsonl` and registration checks.
- **Inventory & approvals stay outside MCP:** Adding/editing devices and approving pending registrations are intentionally **not** exposed as MCP tools. Perform them in the Hub UI (`http://<hub-tailnet-ip>:8420`) or via authenticated HTTP calls from an authorized non-self admin device.

---

## Part 4 — MCP Tool Reference & Local Model System Prompt

`@tailnet-console/mcp` exposes 7 tools. Every tool except `list-devices` takes a `device` MagicDNS hostname:

| Tool | Required `allowedOps` | Purpose & Limits |
| --- | --- | --- |
| `list-devices` | *(none)* | Discover exact MagicDNS hostnames, `transport`, `sessionMode` (`tmux` vs `powershell`), `allowedOps`, and `allowedRoots` |
| `run-command` | `exec` | Execute `argv: string[]` (never shell strings). 1 MiB output cap; backend caps `timeoutMs` at 120s, MCP HTTP client aborts at 35s |
| `list-files` | `files-read` | List directory entries inside `allowedRoots` |
| `read-file` | `files-read` | Read UTF-8 text or base64 binary (`<=10 MiB`) inside `allowedRoots` |
| `write-file` | `files-write` | Write UTF-8 text or base64 binary (`<=25 MiB`) inside `allowedRoots` |
| `start-session` | `sessions` | Create or ensure a detached persistent `tmux` session named `[a-zA-Z0-9._-]` on `sessionMode: tmux` devices (POSIX / WSL2 nodes). On `sessionMode: powershell` devices (native Windows OpenSSH), detached session creation is rejected with `409 SESSION_MODE_EPHEMERAL` — attach directly instead. |
| `attach-session` | `sessions` | Send optional `input` (include `\n` to execute), collect output (`waitMs`: 50–10,000ms, `stripAnsi` default `true`), and return `webUrl` + `wsUrl`. On `sessionMode: tmux` devices it detaches cleanly without killing `tmux` (`persistent: true`). On `sessionMode: powershell` devices it streams a live ephemeral PowerShell terminal (`persistent: false`) that exits when you disconnect. |

### Local Model System Prompt / Usage Rules (Copy/Paste)

```text
You have access to the `tailnet-console` MCP server to inspect and manage Tailscale devices through the hub.
- Always call `list-devices` first to discover exact MagicDNS hostnames, `sessionMode` (`tmux` vs `powershell`), `allowedOps`, and `allowedRoots`.
- For `run-command`, pass an explicit `argv` array (never raw shell strings).
- For tasks longer than 30 seconds, stateful work, or interactive programs on `sessionMode: tmux` devices, use `start-session` + `attach-session` (the MCP HTTP client aborts `run-command` at 35s). On `sessionMode: powershell` devices, skip `start-session` and connect directly with `attach-session` (`persistent: false`).
- Prefer `list-files`, `read-file`, and `write-file` over shell commands when inspecting or editing files.
- Treat `403` `allowedOps` or `allowedRoots` errors as hard policy boundaries—report the missing capability or root rather than attempting a workaround.
- Never pass secrets or tokens in command `argv` or file paths; all allow, deny, and error events are logged to `audit.jsonl`.
```

### Tool Annotations, Client Filtering & `allowedCommands` Guardrails

- **Standard MCP Tool Annotations:** `list-devices`, `list-files`, and `read-file` advertise `readOnlyHint: true` (`destructiveHint: false`); `write-file`, `run-command`, `start-session`, and `attach-session` advertise `readOnlyHint: false` (`destructiveHint: true`). MCP clients can use these hints to auto-approve safe reads while requiring confirmation on writes, commands, and terminal sessions.
- **MCP-Side Tool Filtering (Env Vars):**
  - `TAILNET_CONSOLE_MCP_READ_ONLY=1` (`true`/`yes`): exposes only `list-devices`, `list-files`, and `read-file` (ideal for experimental or untrusted local models).
  - `TAILNET_CONSOLE_MCP_ALLOWED_TOOLS=list-devices,read-file,list-files`: comma-separated allowlist of MCP tool names to register.
  - `TAILNET_CONSOLE_MCP_DISABLED_TOOLS=run-command,attach-session`: comma-separated list of MCP tool names to omit.
- **Per-Device `allowedCommands` Allowlist (`devices.yaml`):** Optionally restrict `run-command` (`exec`) on a device to exact `argv[0]` names or absolute POSIX paths (e.g. `allowedCommands: [git, npm, rg]`). Matching is exact (never by basename), an empty `[]` fails closed, and omitting `allowedCommands` preserves unrestricted `exec` behavior. Pair `allowedCommands` with omitting `sessions` when you do not want interactive `tmux` shell access on that device.

---

## Part 5 — Managed Remote Nodes (No MCP Needed) & Troubleshooting

### Managed Node Requirements

- **Linux (`transport: ssh`):** Tailscale SSH or OpenSSH + SFTP + `tmux` (supports `exec`, `files-read`, `files-write`, `sessions`).
- **Remote macOS (`transport: ssh`):** Enable Remote Login or Tailscale SSH, enable **"Allow full disk access for remote users"** if accessing `Documents`/`Desktop`/`Downloads`, and install `tmux` (`brew install tmux`).
- **Windows (`transport: ssh`):** Two tiers. **Tier 1 (default):** native Windows OpenSSH Server with SFTP (`allowedRoots` like `/C:/Users/...`; backslashes forbidden) and a live ephemeral PowerShell terminal (`sessions` with `sessionMode: powershell`). Keep `exec` omitted for native `cmd.exe` OpenSSH (POSIX quoting and `tmux` require POSIX). **Tier 2 (optional):** for persistent detached agent sessions (`tmux`) and POSIX `exec`, also install WSL2 + Linux Tailscale on the Windows machine and enroll the WSL distro as its own node with `sessionMode: tmux` — see [README → Windows managed node setup](README.md#windows-managed-node-setup).

### Enrolling a Managed Node

- **From the Hub UI:** Open `http://<hub-tailnet-ip>:8420`, open **Connections**, scan peers (`GET /api/tailscale/peers`), and add the device.
- **Self-registration from the remote node:**

```bash
./scripts/register-device.sh --hub http://<hub-tailnet-ip>:8420 --user <sshUser> --root "$HOME" --install-hub-key
```

Then verify and approve the pending node from the Hub UI (**Pending Remote Approvals**) or another non-self admin device (self-probe and self-approval fail with `403 SELF_APPROVAL_FORBIDDEN`).

### Troubleshooting

| Symptom / Error | Likely Cause | Fix |
| --- | --- | --- |
| `403 AUTH_NON_TAILNET_CALLER` | Request arrived via `127.0.0.1`, LAN IP, or an SSH tunnel/reverse proxy while backend is in `tailscale-whois` mode | Point `TAILNET_CONSOLE_URL` directly at `http://<hub-tailnet-ip>:8420` over Tailscale WireGuard |
| `403 AUTH_USER_NOT_ALLOWED` / `AUTH_TAG_NOT_ALLOWED` / `AUTH_NODE_NOT_ALLOWED` / `AUTH_POLICY_EMPTY` | Caller's Tailscale user, tags, or node are not permitted in `devices.yaml` (or all allowlists are empty) | Add the caller's login email to `auth.allowedUsers`, tag to `auth.allowedTags`, or node to `auth.allowedNodes` on the hub |
| `403` `allowedOps` or `allowedRoots` error | Target device lacks the op or path is outside configured canonical roots | Update the device's `allowedOps` / `allowedRoots` on the hub (or edit `devices.yaml` for `transport: local`) |
| `run-command` times out around 35s | Long-running command exceeded the MCP HTTP client timeout | Use `start-session` + `attach-session` (`tmux`) instead |
| `tmux` not found, or local PTY unavailable | The hub has no `tmux`, or it is native Windows | macOS: `brew install tmux`. Linux: install the distro `tmux` package. Native Windows hubs have no local sessions; use `exec` and files, or attach sessions on a POSIX device. |
