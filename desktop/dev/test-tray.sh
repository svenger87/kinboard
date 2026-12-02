#!/usr/bin/env bash
# Closing the window with notifications on, on Linux (RFC-025 §14.2): the app
# stays in the panel's tray where it can, and quits otherwise, without the
# panic Tauri's tray loader has when libayatana-appindicator is missing.
#   cd desktop/src-tauri && cargo build && cd ../..
#   dbus-run-session -- xvfb-run -a -s '-screen 0 1280x800x24' bash desktop/dev/test-tray.sh [tray|no-panel|no-library]
# `tray` runs a stand-in panel (sni-watcher.py) and needs the library;
# `no-panel` has the library but no panel; `no-library` is for a system
# without the library (a container), with a panel.
set -euo pipefail

case=${1:-tray}
binary=${TIEDENWERK_TEST_BINARY:-desktop/src-tauri/target/debug/tiedenwerk-desktop}
tmp=$(mktemp -d)
export TIEDENWERK_MOCK_STATE=$tmp/mock
trace=$tmp/trace.jsonl

cleanup() {
  kill "${app_pid:-}" "${mock_pid:-}" "${wm_pid:-}" "${watcher_pid:-}" 2>/dev/null || true
  pkill -f "/${binary##*/}$" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; echo "--- trace" >&2; cat "$trace" >&2 2>/dev/null || true
  echo "--- app" >&2; tail -20 "$tmp/app.log" >&2 2>/dev/null || true
  echo "--- mock" >&2; tail -5 "$tmp/mock.log" >&2 2>/dev/null || true; exit 1; }
ok() { echo "ok   $*"; }
wait_for() { for ((n = 0; n < $3 * 4; n++)); do grep -q -- "$2" "$1" 2>/dev/null && return 0; sleep 0.25; done; return 1; }
alive() { kill -0 "$app_pid" 2>/dev/null; }
visible() { xdotool search --onlyvisible --name '^Tiedenwerk$' >/dev/null 2>&1; }

mkdir -p "$tmp/mock" "$tmp/home" "$tmp/config/de.tiedenwerk.desktop"
python3 desktop/dev/mock-server.py 2>"$tmp/mock.log" &
mock_pid=$!
xfwm4 --replace >/dev/null 2>&1 &
wm_pid=$!
if [[ $case != no-panel ]]; then
  python3 desktop/dev/sni-watcher.py >"$tmp/watcher.log" 2>&1 &
  watcher_pid=$!
  wait_for "$tmp/watcher.log" 'watcher ready' 10 || fail "the stand-in panel did not start"
fi
# A saved server with notifications on: the app reconnects by itself.
printf 'http://127.0.0.1:8766/' >"$tmp/config/de.tiedenwerk.desktop/server-url"
printf '1' >"$tmp/config/de.tiedenwerk.desktop/notifications-enabled"
launch() {
  HOME=$tmp/home XDG_CONFIG_HOME=$tmp/config TIEDENWERK_TEST_TRACE=$trace XDG_CURRENT_DESKTOP=GNOME \
    WEBKIT_DISABLE_DMABUF_RENDERER=1 LIBGL_ALWAYS_SOFTWARE=1 "$binary" >>"$tmp/app.log" 2>&1 &
}
launch
app_pid=$!
wait_for "$trace" '"connected"' 30 || fail "did not connect"
wait_for "$tmp/mock/reports" '^loaded:' 20 || fail "the server page did not load"
sleep 1
main=$(xdotool search --onlyvisible --name '^Tiedenwerk$' | head -1)
# The close button, as a person would (the window manager asks the app).
wmctrl -i -c "$main"

if [[ $case == tray ]]; then
  wait_for "$trace" '"where":"tray"},"event":"to-background"' 10 || fail "closing did not go to the tray"
  sleep 1
  alive || fail "the app quit"
  visible && fail "the window is still on screen"
  wait_for "$tmp/watcher.log" '^registered ' 10 || fail "no icon reached the panel"
  ok "closing keeps the app in the tray: window hidden, icon registered with the panel"
  grep -q '"library":"libayatana-appindicator3.so.1"' "$trace" || fail "library: $(grep tray-library "$trace")"
  launch
  for ((n = 0; n < 40; n++)); do visible && break; sleep 0.25; done
  visible || fail "a second start did not bring the window back"
  alive || fail "the first app ended"
  ok "a second start brings the window back from the tray"
else
  for ((n = 0; n < 40; n++)); do alive || break; sleep 0.25; done
  alive && fail "closing did not quit"
  grep -q '"to-background"' "$trace" && fail "it went to the background"
  grep -qi 'panic' "$tmp/app.log" && fail "a panic: $(grep -i -m1 panic "$tmp/app.log")"
  if [[ $case == no-library ]]; then
    grep -q '{"library":null},"event":"tray-library"' "$trace" || fail "library: $(grep tray-library "$trace")"
  fi
  grep -q "\"event\":\"tray-library\"" "$trace" || fail "the tray was never considered"
  ok "$case: closing quits, no panic"
fi
