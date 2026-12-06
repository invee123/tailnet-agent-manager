#!/usr/bin/env bash
set -euo pipefail

HUB_URL=""
SSH_USER="$(whoami)"
SSH_PORT=22
DISPLAY_NAME="$(hostname -s 2>/dev/null || hostname)"
HOSTNAME_OVERRIDE=""
NOTES=""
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
  --root <path>       Suggested allowed root path (repeatable; default: $HOME)
  --op <op>           Suggested op: exec | files-read | files-write | sessions (repeatable)
  --tag <tag>         Suggested tag (repeatable)
  --notes <text>      Optional note shown in the hub approval queue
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
  ROOTS+=("$HOME")
fi

if [ "${#OPS[@]}" -eq 0 ]; then
  OPS=("exec" "files-read" "files-write" "sessions")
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
