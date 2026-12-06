#!/usr/bin/env bash
set -euo pipefail

LABEL="${TAILNET_CONSOLE_LAUNCHD_LABEL:-dev.tailnet-console.agent}"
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
    -h|--help)
      cat <<'EOF'
Usage: uninstall.sh [--dry-run] [--label <label>]

Idempotently boots out and removes ~/Library/LaunchAgents/<label>.plist
without modifying any other LaunchAgent, config files, or logs.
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
  echo "Refusing to run as root; uninstall LaunchAgent as your regular macOS user." >&2
  exit 1
fi

if [ "$(uname -s)" != "Darwin" ]; then
  echo "launchd LaunchAgent uninstallation is only supported on macOS (Darwin)." >&2
  exit 1
fi

PLIST_DST="$HOME/Library/LaunchAgents/${LABEL}.plist"
UID_NUM="$(id -u)"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[dry-run] Would run:"
  echo "  /bin/launchctl bootout \"gui/${UID_NUM}/${LABEL}\" 2>/dev/null || true"
  echo "[dry-run] Would remove ONLY if present: $PLIST_DST"
  exit 0
fi

/bin/launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
if [ -f "$PLIST_DST" ]; then
  rm -f "$PLIST_DST"
  echo "Removed $PLIST_DST"
else
  echo "No LaunchAgent plist present at $PLIST_DST (already uninstalled)."
fi
