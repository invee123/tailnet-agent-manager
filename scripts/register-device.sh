#!/usr/bin/env bash
set -euo pipefail

HUB_URL=""
SSH_USER="$(whoami)"
SSH_PORT=22
DISPLAY_NAME="$(hostname -s 2>/dev/null || hostname)"
HOSTNAME_OVERRIDE=""
NOTES=""
INSTALL_HUB_KEY=0
declare -a ROOTS=()
declare -a OPS=()
declare -a TAGS=()

usage() {
  cat <<'EOF'
Usage: register-device.sh --hub <http://hub-ip-or-host:8420> [options]

Submits this device's info to the Tailnet Console hub's pending approval queue.
Tailscale WhoIs on the hub automatically verifies this device's MagicDNS identity.

Options:
  --hub <url>         Required hub URL (e.g. http://100.x.y.z:8420)
  --user <sshUser>    SSH login username on this device (default: current user)
  --port <sshPort>    SSH port (default: 22)
  --name <label>      Display name shown in the hub UI (default: hostname -s)
  --hostname <fqdn>   Explicit MagicDNS hostname (optional; verified by WhoIs)
  --root <path>       Suggested allowed root path (repeatable; default: $HOME/Projects)
  --op <op>           Suggested op: exec | files-read | files-write | sessions (repeatable; default: exec, files-read)
  --tag <tag>         Suggested tag (repeatable)
  --notes <text>      Optional note shown in the hub approval queue
  --install-hub-key   Fetch the hub's SSH public key (/api/enrollment/ssh-pubkey) and add it to ~/.ssh/authorized_keys
  -h, --help          Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --hub)
      HUB_URL="${2:-}"
      shift 2
      ;;
    --user)
      SSH_USER="${2:-}"
      shift 2
      ;;
    --port)
      SSH_PORT="${2:-}"
      shift 2
      ;;
    --name)
      DISPLAY_NAME="${2:-}"
      shift 2
      ;;
    --hostname)
      HOSTNAME_OVERRIDE="${2:-}"
      shift 2
      ;;
    --root)
      ROOTS+=("${2:-}")
      shift 2
      ;;
    --op)
      OPS+=("${2:-}")
      shift 2
      ;;
    --tag)
      TAGS+=("${2:-}")
      shift 2
      ;;
    --notes)
      NOTES="${2:-}"
      shift 2
      ;;
    --install-hub-key)
      INSTALL_HUB_KEY=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ -z "$HUB_URL" ]; then
  echo "Error: --hub <url> is required." >&2
  usage >&2
  exit 2
fi

if ! [[ "$SSH_PORT" =~ ^[0-9]+$ ]] || [ "$SSH_PORT" -lt 1 ] || [ "$SSH_PORT" -gt 65535 ]; then
  echo "Error: --port must be an integer between 1 and 65535." >&2
  exit 2
fi

if [ "${#ROOTS[@]}" -eq 0 ] && [ -n "${HOME:-}" ]; then
  ROOTS+=("$HOME/Projects")
fi

if [ "${#OPS[@]}" -eq 0 ]; then
  OPS=("exec" "files-read")
fi

UNAME_S="$(uname -s 2>/dev/null || echo unknown)"
OS_LABEL="$(printf '%s' "$UNAME_S" | tr '[:upper:]' '[:lower:]')"
if [ "$OS_LABEL" = "darwin" ]; then
  OS_LABEL="macOS"
fi

if [ "${#TAGS[@]}" -eq 0 ]; then
  TAGS+=("$(printf '%s' "$OS_LABEL" | tr '[:upper:]' '[:lower:]')")
fi

build_json_payload() {
  if command -v python3 >/dev/null 2>&1; then
    ROOTS_JOINED="$(printf '%s\n' "${ROOTS[@]}")"
    OPS_JOINED="$(printf '%s\n' "${OPS[@]}")"
    TAGS_JOINED="$(printf '%s\n' "${TAGS[@]}")"
    export REG_DISPLAY_NAME="$DISPLAY_NAME"
    export REG_OS="$OS_LABEL"
    export REG_SSH_USER="$SSH_USER"
    export REG_SSH_PORT="$SSH_PORT"
    export REG_HOSTNAME="$HOSTNAME_OVERRIDE"
    export REG_NOTES="$NOTES"
    export REG_ROOTS="$ROOTS_JOINED"
    export REG_OPS="$OPS_JOINED"
    export REG_TAGS="$TAGS_JOINED"
    python3 - <<'PY'
import json, os

def split_lines(key):
    return [line for line in os.environ.get(key, "").splitlines() if line.strip()]

payload = {
    "displayName": os.environ["REG_DISPLAY_NAME"],
    "os": os.environ["REG_OS"],
    "sshUser": os.environ["REG_SSH_USER"],
    "sshPort": int(os.environ["REG_SSH_PORT"]),
    "suggestedRoots": split_lines("REG_ROOTS"),
    "suggestedOps": split_lines("REG_OPS"),
    "tags": split_lines("REG_TAGS"),
}
if os.environ.get("REG_HOSTNAME"):
    payload["hostname"] = os.environ["REG_HOSTNAME"]
if os.environ.get("REG_NOTES"):
    payload["notes"] = os.environ["REG_NOTES"]

print(json.dumps(payload))
PY
    return
  fi

  if command -v jq >/dev/null 2>&1; then
    jq -n \
      --arg displayName "$DISPLAY_NAME" \
      --arg os "$OS_LABEL" \
      --arg sshUser "$SSH_USER" \
      --argjson sshPort "$SSH_PORT" \
      --arg hostname "$HOSTNAME_OVERRIDE" \
      --arg notes "$NOTES" \
      --arg roots "$(printf '%s\n' "${ROOTS[@]}")" \
      --arg ops "$(printf '%s\n' "${OPS[@]}")" \
      --arg tags "$(printf '%s\n' "${TAGS[@]}")" \
      '{
        displayName: $displayName,
        os: $os,
        sshUser: $sshUser,
        sshPort: $sshPort,
        suggestedRoots: ($roots | split("\n") | map(select(length > 0))),
        suggestedOps: ($ops | split("\n") | map(select(length > 0))),
        tags: ($tags | split("\n") | map(select(length > 0)))
      }
      + (if $hostname != "" then {hostname: $hostname} else {} end)
      + (if $notes != "" then {notes: $notes} else {} end)'
    return
  fi

  echo "Error: python3 or jq is required to encode registration JSON safely." >&2
  exit 1
}

install_hub_ssh_key() {
  local pubkey_url="${HUB_URL%/}/api/enrollment/ssh-pubkey"
  local key_json=""
  local pubkey=""

  if ! key_json="$(curl -fsS "$pubkey_url")"; then
    echo "Warning: could not fetch hub SSH public key from ${pubkey_url}" >&2
    return 1
  fi

  if command -v python3 >/dev/null 2>&1; then
    pubkey="$(printf '%s' "$key_json" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("publicKey","") if d.get("configured") else "")')"
  elif command -v jq >/dev/null 2>&1; then
    pubkey="$(printf '%s' "$key_json" | jq -r 'if .configured then (.publicKey // "") else "" end')"
  else
    echo "Error: python3 or jq is required to parse hub SSH public key JSON." >&2
    return 1
  fi

  if [ -z "$pubkey" ]; then
    echo "Hub has no SSH public key configured (using Tailscale SSH or ssh-agent); skipping authorized_keys."
    return 0
  fi

  if printf '%s' "$pubkey" | grep -qi 'PRIVATE KEY'; then
    echo "Error: refusing invalid key response containing PRIVATE KEY." >&2
    return 1
  fi

  local line_count
  line_count="$(printf '%s\n' "$pubkey" | wc -l | tr -d ' ')"
  if [ "$line_count" -ne 1 ] || ! printf '%s\n' "$pubkey" | grep -Eq '^(ssh-(ed25519|rsa)|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)[[:space:]]+[A-Za-z0-9+/=]+([[:space:]].*)?$'; then
    echo "Error: unexpected OpenSSH public key format returned by hub." >&2
    return 1
  fi

  mkdir -p "$HOME/.ssh"
  chmod 700 "$HOME/.ssh"
  touch "$HOME/.ssh/authorized_keys"
  chmod 600 "$HOME/.ssh/authorized_keys"

  if grep -qxF "$pubkey" "$HOME/.ssh/authorized_keys"; then
    echo "Hub SSH public key is already authorized in ~/.ssh/authorized_keys."
  else
    printf '%s\n' "$pubkey" >> "$HOME/.ssh/authorized_keys"
    echo "Added hub SSH public key to ~/.ssh/authorized_keys."
  fi
}

if [ "$INSTALL_HUB_KEY" -eq 1 ]; then
  install_hub_ssh_key
fi

PAYLOAD="$(build_json_payload)"
TARGET_URL="${HUB_URL%/}/api/registrations"

echo "Submitting device registration to ${TARGET_URL}..."
RESPONSE="$(curl -sS -w '\n%{http_code}' -X POST \
  -H 'Content-Type: application/json' \
  -d "$PAYLOAD" \
  "$TARGET_URL")"

HTTP_CODE="$(printf '%s' "$RESPONSE" | tail -n 1)"
BODY="$(printf '%s' "$RESPONSE" | sed '$d')"

echo "HTTP ${HTTP_CODE}: ${BODY}"
if [ "$HTTP_CODE" -lt 200 ] || [ "$HTTP_CODE" -ge 300 ]; then
  exit 1
fi
