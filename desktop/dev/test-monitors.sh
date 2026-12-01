#!/usr/bin/env bash
# A wall screen on a PC with two screens (RFC-025 §5.2): two virtual
# monitors side by side on one X display, the menu's "Next screen".
#   cd desktop/src-tauri && cargo build && cd ../..
# Xvfb has one output and GDK ignores RandR monitors without one, so this
# needs Xorg with the dummy driver (xserver-xorg-video-dummy) and two
# outputs; desktop/dev/xorg-dummy.conf, copied to /etc/X11/tw-dummy.conf (it must sit under
# /etc/X11 for a non-root Xorg):
#   Xorg :77 -config tw-dummy.conf -noreset -nolisten tcp &
#   DISPLAY=:77 dbus-run-session -- bash desktop/dev/test-monitors.sh [shots-dir]
set -euo pipefail

shots=${1:-}
binary=${TIEDENWERK_TEST_BINARY:-desktop/src-tauri/target/debug/tiedenwerk-desktop}
tmp=$(mktemp -d)
export TIEDENWERK_MOCK_STATE=$tmp/mock
trace=$tmp/trace.jsonl
reports=$tmp/mock/reports
pass=0
cleanup() { kill "${app_pid:-}" "${mock_pid:-}" "${wm_pid:-}" 2>/dev/null || true; rm -rf "$tmp"; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; echo "--- trace" >&2; cat "$trace" >&2 2>/dev/null || true; exit 1; }
ok() { pass=$((pass + 1)); echo "ok   $*"; }
count() { local c; c=$(grep -c -- "$2" "$1" 2>/dev/null) || true; echo "${c:-0}"; }
wait_for() {
  local need=${4:-1}
  for ((n = 0; n < $3 * 4; n++)); do (( $(count "$1" "$2") >= need )) && return 0; sleep 0.25; done
  return 1
}
send() {
  echo "$1" >"$tmp/mock/cmd"
  for ((n = 0; n < 40; n++)); do [[ -e $tmp/mock/cmd ]] || return 0; sleep 0.25; done
  fail "page never took command $1"
}
shot() { [[ -n $shots ]] && import -window root "$shots/$1.png" || true; }
# Screen coordinates on the left or right 1280x800 monitor.
tap() { xdotool mousemove "$1" "$2" click 1; }
# The PIN pad on the monitor starting at x=$1 (see test-shell.sh).
tap_pin() {
  local d x y
  for ((i = 0; i < ${#2}; i++)); do
    d=${2:i:1}
    if [[ $d == 0 ]]; then x=640; y=532; else x=$((520 + ((d - 1) % 3) * 120)); y=$((352 + ((d - 1) / 3) * 60)); fi
    tap $(($1 + x)) "$y"; sleep 0.15
  done
}
geometry() { xdotool getwindowgeometry "$main" | awk '/Position/ {print $2} /Geometry/ {print $2}' | paste -sd' '; }

xrandr --fb 2560x800
xrandr --addmode DUMMY1 1280x800 2>/dev/null || true
xrandr --output DUMMY1 --mode 1280x800 --right-of DUMMY0
(( $(xrandr --listmonitors | head -1 | awk '{print $2}') == 2 )) || fail "the display has no two screens"
mkdir -p "$tmp/mock" "$tmp/home"
python3 desktop/dev/mock-server.py 2>"$tmp/mock.log" &
mock_pid=$!
xfwm4 --replace >/dev/null 2>&1 &
wm_pid=$!
sleep 1
HOME=$tmp/home XDG_CONFIG_HOME=$tmp/config TIEDENWERK_TEST_TRACE=$trace XDG_CURRENT_DESKTOP=cage TIEDENWERK_NO_RADAR=1 \
  WEBKIT_DISABLE_DMABUF_RENDERER=1 LIBGL_ALWAYS_SOFTWARE=1 "$binary" >"$tmp/app.log" 2>&1 &
app_pid=$!
setup=$(xdotool search --sync --onlyvisible --name '^Tiedenwerk$' | head -1)
sleep 1
xdotool windowactivate --sync "$setup" type --clearmodifiers 'http://127.0.0.1:8766'
xdotool key Return
wait_for "$reports" '^loaded:' 15 || fail "the server page did not load"
main=$(xdotool search --onlyvisible --name '^Tiedenwerk$' | head -1)

send kiosk
wait_for "$trace" '"kind":"notice"' 5 || fail "becoming a wall screen did not ask"
sleep 1
# The question's Yes (the card is centred in the window).
xdotool mousemove --window "$main" 740 416 click 1
wait_for "$trace" '"kiosk":true' 5 || fail "did not become a wall screen"
wait_for "$trace" '"event":"monitor"' 5 || fail "no screen was chosen"
grep -q '"count":2' "$trace" || fail "the app saw one screen: $(grep '"monitor"' "$trace")"
sleep 1
[[ $(geometry) == "0,0 1280x800" ]] || fail "the wall screen is not the primary screen: $(geometry)"
ok "two screens: the wall screen fills the primary one"

echo -n 4711 > "$tmp/mock/pin"
xdotool windowactivate --sync "$main" key ctrl+comma
wait_for "$trace" '"then":"menu"' 5 || fail "the menu did not ask for the PIN"
sleep 0.5; tap_pin 0 4711
wait_for "$trace" '"kind":"menu"' 5 || fail "the right PIN did not open the menu"
sleep 1; shot menu-two-screens
grep -q 'DUMMY0' <<<"$(grep '"event":"monitor"' "$trace")" || fail "the trace names no screen"
tap 604 262
for ((n = 0; n < 20; n++)); do [[ $(geometry) == "1280,0 1280x800" ]] && break; sleep 0.25; done
[[ $(geometry) == "1280,0 1280x800" ]] || { shot next-screen; tail -5 "$trace" >&2; fail "Next screen did not move the wall screen: $(geometry)"; }
grep -q '"name":"DUMMY1"' "$tmp/config/"*/wall-monitor.json 2>/dev/null || fail "the choice was not kept: $(cat "$tmp/config/"*/wall-monitor.json 2>/dev/null)"
ok "Next screen moves the wall screen to the other screen and keeps the choice"

restart() {
  kill "$app_pid"; wait "$app_pid" 2>/dev/null || true
  HOME=$tmp/home XDG_CONFIG_HOME=$tmp/config TIEDENWERK_TEST_TRACE=$trace XDG_CURRENT_DESKTOP=cage TIEDENWERK_NO_RADAR=1 \
    WEBKIT_DISABLE_DMABUF_RENDERER=1 LIBGL_ALWAYS_SOFTWARE=1 "$binary" >"$tmp/app.log" 2>&1 &
  app_pid=$!
  main=$(xdotool search --sync --onlyvisible --name '^Tiedenwerk$' | head -1)
  wait_for "$trace" '"kiosk":true' 20 "$1" || fail "did not come back as a wall screen"
  sleep 2
  main=$(xdotool search --onlyvisible --name '^Tiedenwerk$' | head -1)
}
restart 2
[[ $(geometry) == "1280,0 1280x800" ]] || fail "after a restart the wall screen is not on the chosen screen: $(geometry)"
ok "after a restart the wall screen comes back on the chosen screen"

xrandr --output DUMMY1 --off
restart 3
[[ $(geometry) == "0,0 1280x800" ]] || fail "with the chosen screen unplugged the wall screen is not on the primary: $(geometry)"
xrandr --output DUMMY1 --mode 1280x800 --right-of DUMMY0
ok "the chosen screen unplugged: the primary"
echo "$pass checks passed (monitors)"
