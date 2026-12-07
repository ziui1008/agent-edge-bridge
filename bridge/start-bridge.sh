#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WS_PORT="${BRIDGE_WS_PORT:-9223}"
HTTP_PORT="${BRIDGE_HTTP_PORT:-9224}"
PID_FILE="$HERE/bridge.pid"
LOG_FILE="$HERE/bridge.log"
CMD="${1:-start}"

health_check() {
  curl -fsS --max-time 2 "http://127.0.0.1:${HTTP_PORT}/health" 2>/dev/null || return 1
}

stop_bridge() {
  if health_check >/dev/null 2>&1; then
    if [ -n "${BRIDGE_TOKEN:-}" ]; then
      curl -fsS -X POST -H "Authorization: Bearer ${BRIDGE_TOKEN}" -H "Content-Type: application/json" -d '{}' "http://127.0.0.1:${HTTP_PORT}/shutdown" >/dev/null 2>&1 || true
    else
      curl -fsS -X POST -H "Content-Type: application/json" -d '{}' "http://127.0.0.1:${HTTP_PORT}/shutdown" >/dev/null 2>&1 || true
    fi
    sleep 0.4
  fi
  if [ -f "$PID_FILE" ]; then
    PID="$(tr -d '[:space:]' < "$PID_FILE" || true)"
    if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
      kill "$PID" 2>/dev/null || true
    fi
    rm -f "$PID_FILE"
  fi
}

case "$CMD" in
  status)
    if OUT="$(health_check)"; then
      printf '%s\n' "$OUT"
    else
      echo "bridge offline (http://127.0.0.1:${HTTP_PORT})"
      exit 1
    fi
    ;;
  stop)
    stop_bridge
    echo "bridge stopped"
    ;;
  restart)
    stop_bridge
    exec "$0" start
    ;;
  start)
    if health_check >/dev/null 2>&1; then
      echo "bridge already running on http://127.0.0.1:${HTTP_PORT}"
      exit 0
    fi
    nohup node "$HERE/bridge.mjs" --port "$WS_PORT" --http "$HTTP_PORT" --log "$LOG_FILE" >/dev/null 2>"$LOG_FILE.err" &
    echo $! > "$PID_FILE"
    for _ in $(seq 1 20); do
      if health_check >/dev/null 2>&1; then
        echo "bridge started (pid $(cat "$PID_FILE")) on ws://127.0.0.1:${WS_PORT} http://127.0.0.1:${HTTP_PORT}"
        exit 0
      fi
      sleep 0.25
    done
    echo "bridge failed to start; check $LOG_FILE" >&2
    exit 1
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status}" >&2
    exit 2
    ;;
esac
