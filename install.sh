#!/usr/bin/env bash
# offline-pwa-kit installer — bash + Termux.
# Usage:
#   bash install.sh              install (if needed) + start in background
#   bash install.sh --foreground run the server in this terminal
#   bash install.sh --start-only just start (skip install steps)
set -euo pipefail
cd "$(dirname "$0")"

say() { printf '%s\n' "$*"; }

is_termux() {
  [ -n "${TERMUX_VERSION:-}" ] || [ -d /data/data/com.termux/files/usr ]
}

find_python() {
  if command -v python3 >/dev/null 2>&1; then echo python3;
  elif command -v python >/dev/null 2>&1; then echo python;
  else echo ""; fi
}

install_python() {
  if is_termux; then
    say "Installing Python via pkg (Termux)..."
    pkg update -y && pkg install -y python
  elif command -v apt-get >/dev/null 2>&1; then
    say "Installing Python via apt-get..."
    sudo apt-get update && sudo apt-get install -y python3
  elif command -v brew >/dev/null 2>&1; then
    say "Installing Python via Homebrew..."
    brew install python
  else
    say "Error: Python 3 not found and no supported installer (pkg/apt-get/brew)." >&2
    say "Install Python 3 manually, then re-run this script." >&2
    exit 1
  fi
}

MODE="background"
case "${1:-}" in
  --foreground) MODE="foreground" ;;
  --start-only) MODE="start-only" ;;
  "") ;;
  *) say "Unknown option: $1 (use --foreground or --start-only)" >&2; exit 1 ;;
esac

PY="$(find_python)"
if [ -z "$PY" ]; then
  if [ "$MODE" = "start-only" ]; then
    say "Error: Python 3 not found." >&2; exit 1
  fi
  install_python
  PY="$(find_python)"
  [ -n "$PY" ] || { say "Error: Python 3 still not found after install." >&2; exit 1; }
fi

if [ ! -f .env ]; then
  cp .env.example .env
  say "Created .env from .env.example (edit it if you need a different port)."
fi

# Read PORT from .env for the health check (default 8901).
PORT="$(grep -E '^PORT=' .env | tail -1 | cut -d= -f2 | tr -d '[:space:]' || true)"
PORT="${PORT:-8901}"

if [ "$MODE" = "foreground" ]; then
  say "Starting offline-pwa-kit on http://127.0.0.1:${PORT} (Ctrl+C to stop)..."
  exec "$PY" server.py
fi

# Background start: stop any previous instance first.
if [ -f .server.pid ]; then
  OLD_PID="$(cat .server.pid || true)"
  if [ -n "${OLD_PID:-}" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    kill "$OLD_PID" || true
    sleep 1
  fi
  rm -f .server.pid
fi

nohup "$PY" server.py > server.log 2>&1 &
echo $! > .server.pid

# Health check (curl if present, else python).
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if command -v curl >/dev/null 2>&1; then
    if curl -fs "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
      say "Server is up: http://127.0.0.1:${PORT}"
      say "Stop it with: bash stop.sh"
      exit 0
    fi
  else
    if "$PY" -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:${PORT}/healthz', timeout=2)" >/dev/null 2>&1; then
      say "Server is up: http://127.0.0.1:${PORT}"
      say "Stop it with: bash stop.sh"
      exit 0
    fi
  fi
  sleep 1
done

say "Error: server did not answer /healthz. Last log lines:" >&2
tail -20 server.log >&2 || true
exit 1
