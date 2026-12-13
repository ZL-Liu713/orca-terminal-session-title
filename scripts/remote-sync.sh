#!/usr/bin/env bash
set -euo pipefail

# Manage the standalone remote-sync daemon on Orca SSH / headless orcad hosts.
# Usage: ./scripts/remote-sync.sh {start|stop|restart|status|logs|once} [extra flags...]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
STATE_DIR="${ORCA_TITLE_SYNC_STATE_DIR:-$HOME/.orca/terminal-session-title}"
PID_FILE="$STATE_DIR/remote-sync.pid"
LOG_FILE="$STATE_DIR/remote-sync.log"
mkdir -p "$STATE_DIR"

find_node() {
  local candidates=()
  if [ -n "${NODE_BIN:-}" ]; then candidates+=("$NODE_BIN"); fi
  if command -v node >/dev/null 2>&1; then candidates+=("$(command -v node)"); fi
  if [ -d "$HOME/.nvm/versions/node" ]; then
    while IFS= read -r bin; do
      candidates+=("$bin")
    done < <(ls -1d "$HOME/.nvm/versions/node"/v*/bin/node 2>/dev/null | sort -Vr)
  fi
  candidates+=("$HOME/.volta/bin/node" "/usr/local/bin/node" "/usr/bin/node")

  for bin in "${candidates[@]}"; do
    [ -x "$bin" ] || continue
    local ver major minor
    ver="$("$bin" -v 2>/dev/null | sed 's/^v//')" || continue
    major="${ver%%.*}"
    minor="${ver#*.}"
    minor="${minor%%.*}"
    if [ "${major:-0}" -gt 22 ] || { [ "${major:-0}" -eq 22 ] && [ "${minor:-0}" -ge 6 ]; }; then
      echo "$bin"
      return 0
    fi
  done
  return 1
}

is_running() {
  if [ ! -f "$PID_FILE" ]; then return 1; fi
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

CMD="${1:-status}"
shift || true

case "$CMD" in
  once)
    NODE="$(find_node)" || { echo "Error: Node.js >= 22.6 is required." >&2; exit 1; }
    exec "$NODE" "$ROOT_DIR/src/remote-sync.ts" --once "$@"
    ;;
  start)
    if is_running; then
      echo "remote-sync already running (pid=$(cat "$PID_FILE"))"
      exit 0
    fi
    NODE="$(find_node)" || { echo "Error: Node.js >= 22.6 is required." >&2; exit 1; }
    # Rotate log if > 1 MB
    if [ -f "$LOG_FILE" ] && [ "$(wc -c < "$LOG_FILE")" -gt 1048576 ]; then
      tail -n 200 "$LOG_FILE" > "$LOG_FILE.tmp" && mv "$LOG_FILE.tmp" "$LOG_FILE"
    fi
    if command -v setsid >/dev/null 2>&1; then
      setsid "$NODE" "$ROOT_DIR/src/remote-sync.ts" "$@" >>"$LOG_FILE" 2>&1 </dev/null &
    else
      nohup "$NODE" "$ROOT_DIR/src/remote-sync.ts" "$@" >>"$LOG_FILE" 2>&1 </dev/null &
    fi
    NEW_PID=$!
    echo "$NEW_PID" > "$PID_FILE"
    sleep 0.5
    if kill -0 "$NEW_PID" 2>/dev/null; then
      echo "remote-sync started (pid=$NEW_PID, log=$LOG_FILE)"
    else
      echo "remote-sync failed to start; recent log:" >&2
      tail -n 20 "$LOG_FILE" >&2 || true
      rm -f "$PID_FILE"
      exit 1
    fi
    ;;
  stop)
    if is_running; then
      PID="$(cat "$PID_FILE")"
      kill "$PID" 2>/dev/null || true
      rm -f "$PID_FILE"
      echo "remote-sync stopped (pid=$PID)"
    else
      rm -f "$PID_FILE"
      echo "remote-sync is not running"
    fi
    ;;
  restart)
    "$0" stop
    "$0" start "$@"
    ;;
  status)
    if is_running; then
      echo "remote-sync running (pid=$(cat "$PID_FILE"), log=$LOG_FILE)"
    else
      echo "remote-sync not running"
      exit 1
    fi
    ;;
  logs)
    tail -n "${1:-40}" "$LOG_FILE" 2>/dev/null || echo "(no log yet)"
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status|logs|once} [extra flags...]" >&2
    exit 2
    ;;
esac
