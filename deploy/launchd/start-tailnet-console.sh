#!/bin/sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)"
ENV_FILE="${TAILNET_CONSOLE_ENV_FILE:-$HOME/.config/tailnet-console/env}"
BASE_PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

case ":${PATH:-}:" in
  *":/opt/homebrew/bin:"*) ;;
  *) PATH="${BASE_PATH}${PATH:+:$PATH}" ;;
esac
export PATH

if [ -f "$ENV_FILE" ]; then
  while IFS= read -r raw_line || [ -n "$raw_line" ]; do
    line="${raw_line%$'\r'}"
    case "$line" in
      ''|'#'*) continue ;;
    esac
    # Trim leading whitespace
    line="${line#"${line%%[![:space:]]*}"}"
    case "$line" in
      ''|'#'*) continue ;;
      export\ *) line="${line#export }" ;;
    esac
    case "$line" in
      *=*)
        key="${line%%=*}"
        val="${line#*=}"
        # Trim trailing whitespace on key
        key="${key%"${key##*[![:space:]]}"}"
        case "$key" in
          ''|*[!A-Za-z0-9_]*|[0-9]*)
            printf 'Ignoring invalid env key in %s\n' "$ENV_FILE" >&2
            continue
            ;;
        esac
        # Strip matching outer single or double quotes
        case "$val" in
          \"*\") val="${val#\"}"; val="${val%\"}" ;;
          \'*\') val="${val#\'}"; val="${val%\'}" ;;
        esac
        export "$key=$val"
        ;;
      *)
        continue
        ;;
    esac
  done < "$ENV_FILE"
fi

if [ -n "${NODE_BIN:-}" ] && [ -x "${NODE_BIN}" ]; then
  :
elif [ -x "$HOME/.local/bin/node" ]; then
  NODE_BIN="$HOME/.local/bin/node"
elif [ -x "/opt/homebrew/bin/node" ]; then
  NODE_BIN="/opt/homebrew/bin/node"
elif [ -x "/usr/local/bin/node" ]; then
  NODE_BIN="/usr/local/bin/node"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
else
  printf 'Node binary not found; set NODE_BIN or ensure node is in PATH\n' >&2
  exit 1
fi

ENTRY_JS="$REPO_DIR/packages/backend/dist/index.js"
if [ ! -f "$ENTRY_JS" ]; then
  printf 'Missing built backend at %s (run npm run build first)\n' "$ENTRY_JS" >&2
  exit 1
fi

if [ "${TAILNET_CONSOLE_CAFFEINATE:-0}" = "1" ] && [ -x /usr/bin/caffeinate ]; then
  exec /usr/bin/caffeinate -i -s -- "$NODE_BIN" "$ENTRY_JS"
fi

exec "$NODE_BIN" "$ENTRY_JS"
