#!/usr/bin/env bash
# Install a per-user systemd unit so the hub runs as the logged-in user and can
# manage local-model files under $HOME. For a dedicated service account, use
# deploy/systemd/tailnet-console.service instead.
set -euo pipefail

ENV_FILE="${TAILNET_CONSOLE_ENV_FILE:-$HOME/.config/tailnet-console/env}"
NODE_OVERRIDE="${NODE_BIN:-}"
UNIT_NAME="${TAILNET_CONSOLE_SYSTEMD_UNIT:-tailnet-console.service}"
DRY_RUN=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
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
Usage: install-user.sh [--dry-run] [--node <path>] [--env-file <path>]

Writes ~/.config/systemd/user/tailnet-console.service and enables it for this
user. The hub process can read local-model files in $HOME. Log in (or enable
linger) so the user manager is running, and make sure this user can connect to
/var/run/tailscale/tailscaled.sock.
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
  echo "Refusing to install a user unit as root. Use deploy/systemd/tailnet-console.service for a system account." >&2
  exit 1
fi

if [ "$DRY_RUN" -eq 0 ] && [ "$(uname -s)" != "Linux" ]; then
  echo "systemd user units install on Linux. Re-run with --dry-run to print the unit." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_PATH="$UNIT_DIR/$UNIT_NAME"

if [ -n "$NODE_OVERRIDE" ]; then
  NODE_BIN="$NODE_OVERRIDE"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
else
  echo "node was not found on PATH. Pass --node /path/to/node." >&2
  exit 1
fi

if [ "$DRY_RUN" -eq 0 ] && [ ! -f "$REPO_DIR/packages/backend/dist/index.js" ]; then
  echo "Missing $REPO_DIR/packages/backend/dist/index.js. Run npm run build first." >&2
  exit 1
fi

if [ "$DRY_RUN" -eq 0 ] && [ ! -f "$ENV_FILE" ]; then
  echo "Missing $ENV_FILE. Copy $REPO_DIR/deploy/tailnet-console.env.example to $ENV_FILE (chmod 0640) first." >&2
  exit 1
fi

UNIT_BODY="$(cat <<EOF
[Unit]
Description=Tailnet Console hub (local model host)

[Service]
Type=simple
EnvironmentFile=${ENV_FILE}
WorkingDirectory=${REPO_DIR}
ExecStart="${NODE_BIN}" "${REPO_DIR}/packages/backend/dist/index.js"
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
)"

if [ "$DRY_RUN" -eq 1 ]; then
  printf 'Would write %s\n\n%s\n' "$UNIT_PATH" "$UNIT_BODY"
  exit 0
fi

mkdir -p "$UNIT_DIR" "$(dirname "$ENV_FILE")"
printf '%s\n' "$UNIT_BODY" >"$UNIT_PATH"
systemctl --user daemon-reload
systemctl --user enable --now "$UNIT_NAME"
echo "Started $UNIT_NAME. If this host should stay up without a login session, run: loginctl enable-linger \"$USER\""
