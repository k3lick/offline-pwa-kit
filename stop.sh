#!/usr/bin/env bash
# Stop the background offline-pwa-kit server started by install.sh.
set -euo pipefail
cd "$(dirname "$0")"

if [ -f .server.pid ]; then
  PID="$(cat .server.pid || true)"
  if [ -n "${PID:-}" ] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID"
    echo "Stopped (PID $PID)."
  else
    echo "No running server found (stale PID file removed)."
  fi
  rm -f .server.pid
else
  echo "No .server.pid — server is not running in the background."
fi
