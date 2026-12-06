#!/usr/bin/env bash
set -euo pipefail

LABEL="${TAILNET_CONSOLE_LAUNCHD_LABEL:-dev.tailnet-console.agent}"
ENV_FILE="${TAILNET_CONSOLE_ENV_FILE:-$HOME/.config/tailnet-console/env}"
NODE_OVERRIDE="${NODE_BIN:-}"
DRY_RUN=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --label)
      if [ "$#" -lt 2 ]; then
        echo "Missing value for --label" >&2
        exit 2
      fi
      LABEL="$2"
      shift 2
      ;;
    --node)
      if [ "$#" -lt 2 ]; then
        echo "Missing value for --node" >&2
        exit 2
      fi
      NODE_OVERRIDE="$2"
      shift 2
      ;;
    --env-file)
      if [ "$#" -lt 2 ]; then
        echo "Missing value for --env-file" >&2
        exit 2
      fi
      ENV_FILE="$2"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: install.sh [--dry-run] [--label <label>] [--node <path>] [--env-file <path>]

Installs the macOS LaunchAgent into ~/Library/LaunchAgents/<label>.plist
with resolved repo, Node, env-file, and HOME paths, creates log/config
directories, and bootstraps the agent in gui/$(id -u).
EOF
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [ "$(id -u)" -eq 0 ]; then
  echo "Refusing to run as root; install LaunchAgent as your regular macOS user." >&2
  exit 1
fi

if [ "$(uname -s)" != "Darwin" ]; then
  echo "launchd LaunchAgent installation is only supported on macOS (Darwin)." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
PLIST_SRC="$SCRIPT_DIR/dev.tailnet-console.agent.plist"
AGENTS_DIR="$HOME/Library/LaunchAgents"
PLIST_DST="$AGENTS_DIR/${LABEL}.plist"
LOG_DIR="$HOME/Library/Logs/tailnet-console"
CONFIG_DIR="$HOME/.config/tailnet-console"
UID_NUM="$(id -u)"

if [ ! -f "$PLIST_SRC" ]; then
  echo "Missing plist template: $PLIST_SRC" >&2
  exit 1
fi

if [ -n "$NODE_OVERRIDE" ]; then
  if [ ! -x "$NODE_OVERRIDE" ]; then
    echo "Specified node binary is not executable: $NODE_OVERRIDE" >&2
    exit 1
  fi
  NODE_BIN="$NODE_OVERRIDE"
elif [ -x "/opt/homebrew/bin/node" ]; then
  NODE_BIN="/opt/homebrew/bin/node"
elif [ -x "/usr/local/bin/node" ]; then
  NODE_BIN="/usr/local/bin/node"
elif [ -x "$HOME/.local/bin/node" ]; then
  NODE_BIN="$HOME/.local/bin/node"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
else
  echo "Could not find node binary; pass --node /path/to/node or add node to PATH." >&2
  exit 1
fi

TMP_PLIST="$(mktemp "${TMPDIR:-/tmp}/${LABEL}.XXXXXX.plist")"
trap 'rm -f "$TMP_PLIST"' EXIT

sed \
  -e "s|__LABEL__|${LABEL}|g" \
  -e "s|__REPO_DIR__|${REPO_DIR}|g" \
  -e "s|__NODE_BIN__|${NODE_BIN}|g" \
  -e "s|__ENV_FILE__|${ENV_FILE}|g" \
  -e "s|__HOME__|${HOME}|g" \
  "$PLIST_SRC" > "$TMP_PLIST"

/usr/bin/plutil -lint "$TMP_PLIST"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[dry-run] Would ensure directories:"
  echo "  $AGENTS_DIR"
  echo "  $LOG_DIR"
  echo "  $CONFIG_DIR"
  echo "[dry-run] Would install ONLY: $PLIST_DST"
  echo "[dry-run] Rendered plist:"
  cat "$TMP_PLIST"
  echo "[dry-run] Would run:"
  echo "  /bin/launchctl bootout \"gui/${UID_NUM}/${LABEL}\" 2>/dev/null || true"
  echo "  /bin/launchctl bootstrap \"gui/${UID_NUM}\" \"$PLIST_DST\""
  exit 0
fi

mkdir -p "$AGENTS_DIR" "$LOG_DIR" "$CONFIG_DIR"
cp "$TMP_PLIST" "$PLIST_DST"
chmod 0644 "$PLIST_DST"
/usr/bin/plutil -lint "$PLIST_DST"

/bin/launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
/bin/launchctl bootstrap "gui/${UID_NUM}" "$PLIST_DST"

echo "Installed and bootstrapped ${LABEL} -> ${PLIST_DST}"
if [ ! -f "$REPO_DIR/packages/backend/dist/index.js" ]; then
  echo "Note: run 'npm run build' in ${REPO_DIR} before starting the service."
fi
if [ ! -f "$CONFIG_DIR/devices.yaml" ]; then
  echo "Note: copy ${REPO_DIR}/config/devices.yaml.example to ${CONFIG_DIR}/devices.yaml and customize it."
fi
if [ ! -f "$ENV_FILE" ]; then
  echo "Note: copy ${REPO_DIR}/deploy/tailnet-console.env.example to ${ENV_FILE} (chmod 0640) and customize it."
fi
