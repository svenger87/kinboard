#!/usr/bin/env bash
# 5b-webapp.sh — run the checkout's webapp as `next dev` against the demo.
#
# Foreground; stops with the process (Ctrl-C) or, when STOP_FILE is set, as
# soon as that file exists — handy when it runs inside a lock wrapper:
#
#   STOP_FILE=/tmp/shots.stop kinboard-devserver-slot scripts/5b-webapp.sh &
#   … capture …
#   touch /tmp/shots.stop
#
# Uses webpack (Turbopack refuses a symlinked node_modules) and the port in
# demo.env (WEBAPP_PORT, default 3201). Needs webapp/node_modules and the
# .env.development.local that 5-bringup-app.sh writes.

set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
load_demo_env

WEBAPP_DIR="$REPO_ROOT/webapp"
[[ -e "$WEBAPP_DIR/node_modules" ]] || { echo "error: $WEBAPP_DIR/node_modules missing." >&2; exit 1; }
[[ -f "$WEBAPP_DIR/.env.development.local" ]] || { echo "error: run scripts/5-bringup-app.sh first." >&2; exit 1; }
if curl -s -o /dev/null "http://127.0.0.1:${WEBAPP_PORT}/"; then
  echo "error: something already answers on :${WEBAPP_PORT}." >&2
  exit 1
fi

cd "$WEBAPP_DIR"
./node_modules/.bin/next dev --webpack -p "$WEBAPP_PORT" &
pid=$!
trap 'kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null' EXIT INT TERM

if [[ -n "${STOP_FILE:-}" ]]; then
  while kill -0 "$pid" 2>/dev/null && [[ ! -e "$STOP_FILE" ]]; do sleep 3; done
else
  wait "$pid"
fi
