#!/usr/bin/env bash
# The desktop shell against disposable servers, in a virtual X display.
#   cd desktop/src-tauri && cargo build && cd ../..
#   dbus-run-session -- xvfb-run -a -s '-screen 0 1280x800x24' bash desktop/dev/test-shell.sh [cage|plain] [shots-dir]
# `cage` pretends to run under Cage (wall screens allowed); `plain` is a
# GNOME/KDE-like session, where the app must refuse to be a wall screen.
set -euo pipefail

session=${1:-cage}
shots=${2:-}
binary=${TIEDENWERK_TEST_BINARY:-desktop/src-tauri/target/debug/tiedenwerk-desktop}
tmp=$(mktemp -d)
export TIEDENWERK_MOCK_STATE=$tmp/mock
trace=$tmp/trace.jsonl
reports=$tmp/mock/reports
pass=0

cleanup() {
  kill "${app_pid:-}" "${mock_pid:-}" "${wm_pid:-}" "${radar_pid:-}" "${announce_pid:-}" "${mock2_pid:-}" "${mock3_pid:-}" \
    "${mock4_pid:-}" "${mock5_pid:-}" "${impostor_pid:-}" "${a_pid:-}" "${b_pid:-}" 2>/dev/null || true
  pkill -f "/${binary##*/}$" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  echo "--- trace" >&2; cat "$trace" >&2 2>/dev/null || true
  echo "--- reports" >&2; cat "$reports" >&2 2>/dev/null || true
  exit 1
}
ok() { pass=$((pass + 1)); echo "ok   $*"; }
count() { local c; c=$(grep -c -- "$2" "$1" 2>/dev/null) || true; echo "${c:-0}"; }
# Top-level windows the app shows (the window manager's client list).
app_windows() { xprop -root _NET_CLIENT_LIST | grep -o '0x[0-9a-f]*' | while read -r id; do
  [[ $(xprop -id "$id" _NET_WM_PID 2>/dev/null | awk '{print $3}') == "$(app_child)" ]] && echo "$id"; done | wc -l; }
wait_for() { # file pattern seconds [minimum count]
  local need=${4:-1}
  for ((n = 0; n < $3 * 4; n++)); do
    (( $(count "$1" "$2") >= need )) && return 0
    sleep 0.25
  done
  return 1
}
send() {
  echo "$1" >"$tmp/mock/cmd"
  for ((n = 0; n < 40; n++)); do [[ -e $tmp/mock/cmd ]] || return 0; sleep 0.25; done
  fail "page never took command $1"
}
# A real mouse click on an element of the server page (popups need a gesture).
click_el() {
  send "locate:$1"
  wait_for "$reports" "^rect:$1:" 5 || fail "page did not locate $1"
  local xy; xy=$(grep "^rect:$1:" "$reports" | tail -1 | cut -d: -f3)
  xdotool mousemove --window "$main" "${xy%,*}" "${xy#*,}" click 1
}
shot() { [[ -n $shots ]] && import -window root "$shots/$1.png" || true; }
# The overlay's question, answered by a tap on its buttons (centred card over
# the 1280x800 dashboard, English in this display). WebKitGTK's child webviews
# don't take the keyboard from a click, so keys are not tried here.
answer() {
  sleep 0.5
  if [[ $1 == yes ]]; then xdotool mousemove --window "$main" 740 416 click 1
  else xdotool mousemove --window "$main" 568 416 click 1; fi
}
# The PIN pad, tapped (the card is 400x420, centred in the 1280x800 wall
# screen: rows 60 px apart from y=352, columns at x=520/640/759).
tap_pin() {
  local d x y
  for ((i = 0; i < ${#1}; i++)); do
    d=${1:i:1}
    if [[ $d == 0 ]]; then x=640; y=532
    else x=$((520 + ((d - 1) % 3) * 120)); y=$((352 + ((d - 1) / 3) * 60)); fi
    xdotool mousemove --window "$main" "$x" "$y" click 1
    sleep 0.15
  done
}
# The wall screen's menu (520x540, centred) by its ✕, as a finger would.
close_menu() {
  local before; before=$(count "$trace" '"action":"close"')
  xdotool mousemove --window "$main" 854 174 click 1
  wait_for "$trace" '"action":"close"' 5 $((before + 1)) || fail "the menu's ✕ did not close it"
}
close_sheet() {
  local before; before=$(count "$trace" '"sheet-closed"')
  xdotool mousemove --window "$main" 38 32 click 1
  wait_for "$trace" '"sheet-closed"' 5 $((before + 1)) || fail "the sheet's ✕ did not close it"
}

mkdir -p "$tmp/mock"
python3 desktop/dev/mock-server.py 2>"$tmp/mock.log" &
mock_pid=$!
xfwm4 --replace >/dev/null 2>&1 &
wm_pid=$!
desktop_env=GNOME
[[ $session == cage ]] && desktop_env=cage
# Its own home: the login entry for "start with the computer" goes under
# $HOME/.config/autostart, which must not be the developer's.
mkdir -p "$tmp/home"
# A pretend radar on a pseudo-terminal (someone there while radar-present exists).
python3 desktop/dev/radar-sim.py "$tmp/radar" "$tmp/radar-present" 2>/dev/null &
radar_pid=$!
# $app_pid is the watchdog's supervisor; the app is its child.
launch() {
  HOME=$tmp/home XDG_CONFIG_HOME=$tmp/config TIEDENWERK_TEST_TRACE=$trace XDG_CURRENT_DESKTOP=$desktop_env \
    TIEDENWERK_RADAR_PORT=$tmp/radar \
    WEBKIT_DISABLE_DMABUF_RENDERER=1 LIBGL_ALWAYS_SOFTWARE=1 "$binary" >>"$tmp/app.log" 2>&1 &
  app_pid=$!
}
app_child() { pgrep -P "$app_pid" 2>/dev/null | head -1 || true; }
launch

setup=$(xdotool search --sync --onlyvisible --name '^Tiedenwerk$' | head -1)
sleep 1
# The server announces itself (webapp/image/announce.mjs, the real one) and
# Connect lists it. Its address is the TXT url: this machine's own LAN address
# is taken by the Windows test's mock.
announce() {
  TIEDENWERK_ANNOUNCE_URL=$1 TIEDENWERK_ANNOUNCE_NAME=${2:-Tiedenwerk test} PORT=8766 \
    node webapp/image/announce.mjs >>"$tmp/announce.log" 2>&1 &
  announce_pid=$!
}
announce http://127.0.0.1:8766/
wait_for "$trace" '"discovered","detail":{"count":[1-9]' 20 || grep -q '"count":[1-9]' <(grep discovered "$trace") \
  || fail "Connect did not find the announced server: $(grep discovered "$trace" | tail -1); $(cat "$tmp/announce.log")"
sleep 1; shot connect-found
# A tap on it connects (the centred 540x500 Connect window, its one entry).
xdotool mousemove 640 560 click 1
wait_for "$trace" '"connected"' 15 || fail "did not connect"
wait_for "$reports" '^loaded:' 15 || fail "the server page did not load"
main=$(xdotool search --onlyvisible --name '^Tiedenwerk$' | head -1)
(( $(app_windows) == 1 )) || fail "Connect stayed open beside the dashboard"
ok "Connect lists the server announcing itself; a tap on it connects; one dashboard window"
wait_for "$trace" '"identity-pinned"' 1 || fail "the server's key was not kept at the first connection"
wait_for "$trace" '"page-verified"' 10 || fail "the page load was not checked against the key"
ok "the server's key is kept at the first connection; the page load is checked"
grep -q '^online:true' "$reports" || fail "the page thinks it is offline ($(grep '^online:' "$reports"))"
ok "the page sees the network (navigator.onLine)"

grep -q '^setup-command:denied' "$reports" || fail "the server page reached a setup command"
grep -q '^hello:.*:mode,zoom,reload,display,layout,exit,presence,notify$' "$reports" || fail "hello: $(grep '^hello' "$reports")"
grep -q '^disconnect-api:undefined' "$reports" || fail "the bridge still offers disconnect"
ok "bridge: hello answers, setup commands refused, nothing beyond the RFC's list"

send iframe
sleep 3
[[ $(count "$trace" '"sheet"') == 0 ]] || fail "an iframe from another site opened the sheet"
[[ $(count "$reports" '^GET /') == 1 ]] || fail "an iframe from another site reloaded the dashboard"
ok "an iframe from another site stays an iframe"

for case in click-blank:/ click-same:/?same open:/?opened leave:/?left; do
  cmd=${case%%:*} path=${case#*:}
  if [[ $cmd == open ]]; then
    # A popup needs a real gesture, as in any browser: focus, then a key.
    click_el opener
  else
    send "$cmd"
  fi
  wait_for "$trace" "\"url\":\"http://127.0.0.1:8767$path\"" 8 || fail "$cmd did not open the sheet"
  wait_for "$reports" "^outside-bridge:none:http://127.0.0.1:8767$path\$" 8 || fail "$cmd: the outside site did not report, or got the bridge"
  windows=$(app_windows)
  (( windows == 1 )) || fail "$cmd opened a window ($windows windows)"
  [[ $cmd == click-blank ]] && shot sheet
  close_sheet
  ok "$cmd: sheet in the window, no bridge there, ✕ closes it"
done
grep -q '^outside-command:ALLOWED' "$reports" && fail "an outside site reached a native command"
(( $(count "$reports" '^GET /') == 2 )) || fail "leaving the server should bring the dashboard back once"
ok "a page leaving the server comes back, the site opens in the sheet"

click_el own
wait_for "$reports" '^GET /?own' 8 || fail "a new-tab link to the server did not stay in the window"
[[ $(count "$trace" '"event":"sheet"') == 4 ]] || fail "a link to the server opened the sheet"
ok "the server's own new-tab link stays in the window"

send mailto
wait_for "$trace" '"link-system"' 5 || fail "mailto in a window was not handed to the system"
ok "mailto in a window goes to the system"

send file; send smb
# WebKit refuses file: from a web page before asking the app; smb: reaches
# the app and must be dropped there.
wait_for "$trace" 'smb:.*"link-dropped"' 5 || fail "smb: was not dropped"
(( $(count "$trace" '"link-system"') == 1 )) || fail "a scheme besides mailto reached the system"
ok "file: and smb: never reach the system"

# Either the engine refuses a top-level data: page (the page still answers)
# or it loads and the app brings the dashboard back (a new load).
loads=$(count "$reports" '^GET /')
send replace
sleep 2
echo ping >"$tmp/mock/cmd"
for ((n = 0; n < 32; n++)); do
  grep -q '^pong:' "$reports" && break
  (( $(count "$reports" '^GET /') > loads )) && break
  sleep 0.25
done
if grep -q '^pong:' "$reports"; then echo "     (the engine refused the data: page)"
elif (( $(count "$reports" '^GET /') > loads )); then echo "     (the data: page loaded and the app brought the dashboard back)"
else fail "the dashboard was replaced by a data: page"; fi
ok "the dashboard replaced by a data: page stays or comes back"

loads=$(count "$reports" '^GET /')
send blank
wait_for "$reports" '^GET /' 8 $((loads + 1)) || fail "a dashboard sent to about:blank did not come back"
ok "a dashboard sent to about:blank comes back"

# The watchdog (§7.5): a page stuck in a loop stops beating; after thirty
# seconds a reload is tried, which a script that never yields ignores;
# thirty more and the app starts again, with a fresh renderer.
loads=$(count "$reports" '^GET /')
connected=$(count "$trace" '"connected"')
send hang
wait_for "$trace" '"page-hung"' 50 || fail "a hung page was not noticed"
wait_for "$trace" '"page-still-hung"' 50 || fail "a page still hung after the reload was left so"
wait_for "$trace" '"crashed"' 5 || fail "the supervisor did not see the app end"
wait_for "$trace" '"connected"' 30 $((connected + 1)) || fail "the app did not come back after a hung page"
wait_for "$reports" '^GET /' 20 $((loads + 1)) || fail "the dashboard did not load again after a hung page"
ok "a hung page: a reload after thirty seconds, a fresh start thirty later"

# The app dies: the supervisor starts it again, and it connects again.
child=$(app_child)
[[ -n $child ]] || fail "no app process under the supervisor"
connected=$(count "$trace" '"connected"')
kill -9 "$child"
wait_for "$trace" '"crashed"' 5 || fail "the supervisor did not notice the crash"
wait_for "$trace" '"connected"' 30 $((connected + 1)) || fail "the app did not come back after a crash"
sleep 1
main=$(xdotool search --onlyvisible --name '^Tiedenwerk$' | head -1)
(( $(app_windows) == 1 )) || fail "after a crash: $(app_windows) windows"
ok "an app that dies is started again and connects by itself"

# The mailto hand-off may briefly take focus in this bare session; settle,
# then give the key up to three tries.
sleep 2
for ((try = 0; try < 3; try++)); do
  xdotool windowactivate --sync "$main" || true
  xdotool mousemove --window "$main" 640 600 click 1
  sleep 0.5
  xdotool key --clearmodifiers ctrl+comma
  wait_for "$trace" '"kind":"menu"' 3 && break
done
wait_for "$trace" '"kind":"menu"' 1 || fail "Ctrl+, did not open the app menu"
sleep 1; shot menu
# Copy log (§9): the last lines, a header, to the clipboard.
xdotool mousemove --window "$main" 706 431 click 1; sleep 1; shot copy-log
for ((n = 0; n < 20; n++)); do xclip -o -selection clipboard 2>/dev/null | grep -q '^Tiedenwerk .* on linux' && break; sleep 0.25; done
copied=$(xclip -o -selection clipboard 2>/dev/null || true)
[[ $copied == "Tiedenwerk "*" on linux "* ]] || fail "Copy log did not copy: ${copied:0:80}"
grep -q ' started {' <<<"$copied" || fail "the copied log lacks the start"
(( $(wc -l <<<"$copied") <= 202 )) || fail "Copy log copied more than 200 lines"
ok "the menu's Copy log puts the log's last lines on the clipboard"
xdotool key Escape
wait_for "$trace" '"kind":"hidden"' 5 || fail "Escape did not close the menu"
ok "Ctrl+, opens the app menu, Escape closes it"

touch "$tmp/mock/down"
wait_for "$trace" '"kind":"reconnect"' 40 || fail "no reconnect notice while the server was down"
sleep 1; shot reconnect
(( $(app_windows) == 1 )) || fail "the reconnect notice opened a window"
loads=$(count "$reports" '^GET /')
rm "$tmp/mock/down"
wait_for "$trace" '"online"' 25 || fail "did not notice the server again"
wait_for "$reports" '^GET /' 10 $((loads + 1)) || fail "did not reload after the outage"
ok "an outage shows the notice inside the window; recovery reloads and hides it"

send kiosk
if [[ $session == cage ]]; then
  # The page alone can't make this a wall screen: the app asks, here.
  wait_for "$trace" '"kind":"notice"' 5 || fail "becoming a wall screen did not ask first"
  sleep 1; shot wall-screen-ask
  answer no
  wait_for "$reports" '^mode-error:declined' 5 || fail "saying no did not refuse: $(grep mode- "$reports")"
  ! grep -q '"kiosk":true' "$trace" || fail "became a wall screen without a yes"
  send kiosk
  wait_for "$trace" '"kind":"notice"' 5 2 || fail "the second request did not ask"
  answer yes
  wait_for "$reports" '^mode-ok:kiosk' 5 || fail "kiosk refused under Cage: $(grep mode- "$reports")"
  wait_for "$trace" '"wall-screen-confirmed"' 1 || fail "the yes was not recorded"
  sleep 1
  geometry=$(xdotool getwindowgeometry "$main" | awk '/Geometry/ {print $2}')
  [[ $geometry == 1280x800 ]] || fail "wall screen is $geometry, not the whole screen"
  send click-blank
  wait_for "$trace" '"url":"http://127.0.0.1:8767/"' 8 2 || fail "no sheet on the wall screen"
  sleep 1; shot sheet-kiosk
  close_sheet
  send mailto
  wait_for "$trace" '"link-ignored"' 5 || fail "mailto on a wall screen was not ignored"
  [[ -f $tmp/home/.config/autostart/Tiedenwerk.desktop ]] || fail "a wall screen did not turn on start with the computer"
  [[ ! -e $HOME/.config/autostart/Tiedenwerk.desktop ]] || fail "the test wrote a login entry into the real home"
  ok "a wall screen only after a yes here; fills the screen; sheet works there; mailto ignored; autostart on"

  # Staying awake (§7.3): logind's inhibitor, which it grants only to a
  # session on the active seat (a real Cage kiosk), not to this test's.
  wait_for "$trace" '"keep-awake"' 5 || fail "a wall screen did not ask to stay awake"
  if wait_for "$trace" '"keep-awake-failed"' 3; then
    why=$(grep '"keep-awake-failed"' "$trace" | grep -o '"why":"[^"]*"' | tail -1)
    [[ -n $why && $why != '"why":""' ]] || fail "keep-awake failed without saying why"
    echo "     keep-awake refused here: $why"
  else
    systemd-inhibit --list | grep -q Tiedenwerk || fail "keep-awake said on, logind lists no inhibitor"
  fi
  ok "a wall screen asks to stay awake (and says so when the system refuses)"

  # The radar (§7.1): found by its frames, presence to the server.
  touch "$tmp/radar-present"
  wait_for "$trace" '"event":"radar"' 40 || fail "the radar was not found"
  wait_for "$reports" '^presence:true:150' 10 || fail "the radar's presence did not reach the server"
  ok "the radar is found by its frames; presence goes to the server with the session"

  # The display by day (§7.2): off after the device's delay without anyone.
  utc() { date -u -d "$1" +%H:%M; }
  policy() { send "policy:{\"night\":\"$1\",\"from\":\"$2\",\"to\":\"$3\",\"timeZone\":\"UTC\",\"dayOffAfter\":5}"; }
  policy off "$(utc '+2 hours')" "$(utc '+3 hours')"
  wait_for "$reports" '^policy-ok' 5 || fail "the display policy was refused: $(grep policy- "$reports")"
  rm "$tmp/radar-present"
  wait_for "$trace" '"on":false,"why":"nobody"' 20 || fail "nobody there did not turn the display off"
  wait_for "$reports" '^presence:false' 10 || fail "nobody there did not reach the server"
  touch "$tmp/radar-present"
  wait_for "$trace" '"on":true,"why":"presence"' 10 || fail "someone coming did not turn the display on"
  ok "by day the display goes off when nobody is there and on when someone comes"

  # At night: off, presence doesn't wake it, a touch does (for the delay).
  policy off "$(utc '-1 minute')" "$(utc '+1 hour')"
  wait_for "$trace" '"on":false,"why":"night"' 15 || fail "the night did not turn the display off"
  sleep 3
  [[ $(grep '"event":"display"' "$trace" | tail -1) == *'"why":"night"'* ]] || fail "presence woke the display at night"
  xdotool mousemove --window "$main" 1000 700 click 1
  wait_for "$trace" '"on":true,"why":"night-touch"' 10 || fail "a touch did not wake the display at night"
  wait_for "$trace" '"on":false,"why":"night"' 15 2 || fail "the display stayed on after a touch at night"
  policy clock "$(utc '-1 minute')" "$(utc '+1 hour')"
  wait_for "$trace" '"on":true,"why":"night-clock"' 10 || fail "the night clock did not keep the display on"
  ok "at night: off, presence doesn't wake it, a touch does; the night clock keeps it on"

  # Match my layout (§5.2): a portrait 1080x1920 layout on this 1280x800 screen.
  send layout:1080x1920
  wait_for "$trace" '"factor":0.417' 5 || fail "match my layout: $(grep '"zoom"' "$trace" | tail -1)"
  send layout:null
  wait_for "$trace" '"factor":1.0' 5 || fail "no layout did not go back to zoom 1"
  ok "match my layout zooms a portrait layout to fit, and back"

  # Settings' "Exit app" asks for the PIN in the app.
  echo -n 4711 > "$tmp/mock/pin"
  send exit
  wait_for "$trace" '"then":"quit"' 5 || fail "exitApp did not ask for the PIN"
  sleep 1
  sleep 0.5; xdotool mousemove --window "$main" 520 532 click 1
  kill -0 "$app_pid" || fail "exitApp quit without the PIN"
  ok "exitApp from the page asks for the PIN first"

  # Wall-screen polish (§5.1): no selection outside fields, the cursor hides
  # when still, no context menu, no Ctrl+wheel/pinch zoom.
  xdotool mousemove --window "$main" 900 650; sleep 4
  send wall-state
  wait_for "$reports" '^wall:' 5 || fail "the page did not report its wall state"
  [[ $(grep '^wall:' "$reports" | tail -1) == wall:none:text:none ]] || fail "wall state: $(grep '^wall:' "$reports" | tail -1)"
  xdotool mousemove --window "$main" 905 655; sleep 0.5
  send wall-state
  wait_for "$reports" '^wall:' 5 2 || fail "the page did not report its wall state again"
  [[ $(grep '^wall:' "$reports" | tail -1) != *:none ]] || fail "the cursor stayed hidden after a move"
  xdotool click 3; sleep 1
  ! grep -q '^contextmenu' "$reports" || fail "a right-click reached the page's context menu"
  (( $(app_windows) == 1 )) || { xdotool key Escape; fail "a context menu opened on the wall screen"; }
  xdotool keydown ctrl click 4 keyup ctrl
  wait_for "$reports" '^ctrl-wheel:true' 5 || fail "Ctrl+wheel was not stopped: $(grep ctrl-wheel "$reports")"
  ok "wall screen: no selection outside fields, cursor hides after 3 s, no context menu, no Ctrl+wheel zoom"

  # Five taps in the top-left corner open the menu, behind the PIN (§5.4).
  for ((n = 0; n < 5; n++)); do xdotool mousemove --window "$main" 20 20 click 1; sleep 0.2; done
  wait_for "$trace" '"kind":"lock".*"then":"menu"' 5 || fail "five taps in the corner did not ask for the PIN"
  sleep 0.5; xdotool mousemove --window "$main" 520 532 click 1
  wait_for "$trace" '"kind":"hidden"' 5 || fail "Cancel did not close the corner's PIN prompt"
  ok "five taps in the top-left corner open the PIN prompt for the menu"

  # No file chooser on a wall screen: the page's own input, a detached one,
  # and one in another site's frame (opened as a window, so its script lets
  # it through and WebKitGTK's own refusal is what stops it).
  for el in file detached; do
    click_el $el
    wait_for "$reports" "^picked:${el/file/pick}" 5 || fail "$el was never clicked"
    sleep 2
    (( $(app_windows) == 1 )) || { shot file-chooser; fail "$el opened a file chooser on the wall screen"; }
  done
  send frame-file
  wait_for "$reports" '^frame-file-loaded' 10 || fail "the frame with a file input did not load"
  click_el file-frame
  wait_for "$reports" '^picked:frame' 5 || fail "the frame's input was never clicked"
  wait_for "$trace" '"file-chooser-refused"' 5 || fail "WebKitGTK's chooser was not refused for another site's frame"
  sleep 1
  (( $(app_windows) == 1 )) || fail "another site's frame opened a file chooser on the wall screen"
  ok "no file chooser on a wall screen: page, detached input, another site's frame"

  # Leaving a wall screen needs the family's Settings PIN (§5.4).
  echo -n 4711 > "$tmp/mock/pin"
  # The last click left the keyboard in that frame, where the app's keys
  # aren't caught: a tap on the dashboard itself first.
  xdotool mousemove --window "$main" 1000 700 click 1; sleep 0.3
  xdotool windowactivate --sync "$main" key ctrl+shift+q
  wait_for "$trace" '"kind":"lock".*"then":"quit"' 5 2 || fail "Ctrl+Shift+Q on a wall screen did not ask for the PIN"
  sleep 1; shot pin
  tap_pin 1234
  wait_for "$reports" '^pin-asked:invalid' 5 || fail "the PIN was not checked with the server"
  wait_for "$trace" '"error":"wrong"' 5 || fail "a wrong PIN was not refused"
  sleep 1; shot pin-wrong
  xdotool getwindowname "$main" >/dev/null 2>&1 || fail "a wrong PIN quit the app"
  hidden=$(count "$trace" '"kind":"hidden"')
  xdotool mousemove --window "$main" 520 532 click 1
  wait_for "$trace" '"kind":"hidden"' 5 $((hidden + 1)) || fail "Cancel did not close the PIN prompt"
  xdotool windowactivate --sync "$main" key ctrl+comma
  wait_for "$trace" '"then":"menu"' 5 || fail "the menu on a wall screen did not ask for the PIN"
  sleep 0.5; tap_pin 4711
  wait_for "$trace" '"unlocked"' 5 || fail "the right PIN did not unlock"
  wait_for "$trace" '"kind":"menu"' 5 2 || fail "the menu did not open after the PIN"
  kept=$(find "$tmp/config" -name settings-pin-hash)
  [[ -s $kept ]] || fail "the right PIN was not kept for when the server is away"
  ! grep -q 4711 "$kept" || fail "the PIN is kept in clear"
  close_menu
  ok "on a wall screen quitting and the menu ask for the PIN; a wrong one is refused, the right one kept as a hash"

  touch "$tmp/mock/down"
  wait_for "$trace" '"offline"' 30 2 || fail "the outage went unnoticed"
  xdotool windowactivate --sync "$main" key ctrl+comma
  wait_for "$trace" '"then":"menu"' 5 2 || fail "no PIN prompt while the server is away"
  sleep 0.5; tap_pin 4711
  wait_for "$trace" '"online":false,"result":"ok"\|"result":"ok","online":false' 8 || fail "the kept PIN did not work while the server is away"
  wait_for "$trace" '"unlocked"' 5 2 || fail "no unlock while the server is away"
  sleep 0.5; close_menu
  rm "$tmp/mock/down"
  wait_for "$trace" '"online"' 30 2 || fail "did not come back"
  ok "while the server is away the kept PIN still works"

  # Leave fullscreen (PIN), then F11: the wall screen itself comes back,
  # with its display rules, not just a fullscreen window (1.50.0-rc.2).
  send leave-fs
  wait_for "$trace" '"then":"leave-fullscreen"' 5 || fail "leaving fullscreen did not ask for the PIN"
  sleep 0.5; tap_pin 4711
  wait_for "$trace" '"kiosk":false' 5 || fail "the right PIN did not leave fullscreen"
  nights=$(count "$trace" '"why":"night-clock"')
  walls=$(count "$trace" '"kiosk":true}')
  sleep 1
  xdotool windowactivate --sync "$main" key F11
  wait_for "$trace" '"why":"fullscreen"' 5 || fail "F11 after leaving did not bring the wall screen back"
  wait_for "$trace" '"kiosk":true}' 5 $((walls + 1)) || fail "F11 after leaving made no wall screen"
  wait_for "$trace" '"why":"night-clock"' 5 $((nights + 1)) || fail "the display's night rules did not come back with the wall screen"
  sleep 1
  geometry=$(xdotool getwindowgeometry "$main" | awk '/Geometry/ {print $2}')
  [[ $geometry == 1280x800 ]] || fail "back on the wall the window is $geometry"
  ok "leaving fullscreen takes the PIN; F11 then brings back the wall screen with its night rules"

  send window
  wait_for "$reports" '^mode-ok:window' 5 || fail "window mode refused"
  sleep 0.5
  ! systemd-inhibit --list | grep -q Tiedenwerk || fail "a window still holds the system awake"
  pgrep -f "tail --pid=$(app_child)" >/dev/null && fail "the inhibitor's helper outlived the wall screen"
  ok "back to a window: nothing held awake"
else
  wait_for "$reports" '^mode-error:kiosk-needs-cage' 5 || fail "outside Cage: $(grep mode- "$reports")"
  ! grep -q '"kiosk":true' "$trace" || fail "went fullscreen outside Cage"
  ok "outside Cage the app refuses the wall screen with kiosk-needs-cage"
  # In a window the file chooser opens (and the check above can see one).
  click_el file
  for ((n = 0; n < 20; n++)); do (( $(app_windows) >= 2 )) && break; sleep 0.25; done
  (( $(app_windows) >= 2 )) || fail "the file chooser did not open in a window"
  sleep 1; shot file-chooser-window
  xdotool key Escape
  for ((n = 0; n < 20; n++)); do (( $(app_windows) == 1 )) && break; sleep 0.25; done
  (( $(app_windows) == 1 )) || fail "the file chooser did not close"
  ok "in a window the file chooser opens"
  send wall-state
  wait_for "$reports" '^wall:' 5 || fail "the page did not report its wall state"
  [[ $(grep '^wall:' "$reports" | tail -1) != wall:none:* ]] || fail "a window lost text selection: $(grep '^wall:' "$reports")"
  ok "in a window the page keeps its text selection"
fi

# Another machine answers at the address: a new key.
rm "$tmp/mock/identity-key"
wait_for "$trace" '"identity-lost"' 30 || fail "a changed server key went unnoticed"
sleep 2
xdotool getwindowname "$main" >/dev/null 2>&1 && fail "the dashboard stayed open with a changed key"
(( $(app_windows) == 1 )) || fail "expected only Connect after a changed key ($(app_windows) windows)"
sleep 1; shot identity-changed
ok "a changed server key closes the dashboard and Connect says so"

# Someone here trusts the new key (focus is on "Change server"; the trust button is before it).
setup=$(xdotool search --onlyvisible --name '^Tiedenwerk$' | head -1)
xdotool windowactivate --sync "$setup" key shift+Tab Return
wait_for "$trace" '"identity-trusted"' 15 || fail "trusting the new key did not keep it"
wait_for "$trace" '"connected"' 15 2 || fail "did not connect after trusting the new key"
wait_for "$trace" '"page-verified"' 10 2 || fail "the page under the new key was not verified"
sleep 1
main=$(xdotool search --onlyvisible --name '^Tiedenwerk$' | head -1)
ok "trusting the new key here brings the dashboard back"

# The server moves (a new address from the router): the same key answers
# at 127.0.0.2, the old address goes quiet. The dashboard follows it, after
# checking the key, without anyone at the screen.
mkdir -p "$tmp/mock2" "$tmp/mock3"
cp "$tmp/mock/identity-key" "$tmp/mock2/identity-key"
TIEDENWERK_MOCK_STATE=$tmp/mock2 TIEDENWERK_MOCK_HOST=127.0.0.2 python3 desktop/dev/mock-server.py 2>"$tmp/mock2.log" &
mock2_pid=$!
# First an impostor at 127.0.0.3: it announces the real key (fetched from the
# real server) but has its own. Not followed.
TIEDENWERK_MOCK_STATE=$tmp/mock3 TIEDENWERK_MOCK_HOST=127.0.0.3 python3 desktop/dev/mock-server.py 2>"$tmp/mock3.log" &
mock3_pid=$!
kill "$announce_pid"; sleep 0.5
announce http://127.0.0.3:8766/ Impostor
sleep 3
touch "$tmp/mock/down"
wait_for "$trace" '127\.0\.0\.3.*"follow-refused"' 60 || fail "the impostor was never checked"
! grep -q '"followed"' "$trace" || fail "the dashboard followed an announcement that couldn't prove the key"
grep -q '^GET /' "$tmp/mock3/reports" 2>/dev/null && fail "the impostor's page was opened"
ok "an announcement claiming the key without proving it is not followed"
online=$(count "$trace" '"online"')
kill "$announce_pid"; rm "$tmp/mock/down"
wait_for "$trace" '"online"' 30 $((online + 1)) || fail "the old address did not come back"
if [[ $session == cage ]]; then
  # A wall screen again (said yes to before for this server: no question).
  send kiosk
  wait_for "$reports" '^mode-ok:kiosk' 5 2 || fail "the wall screen did not come back: $(grep mode- "$reports" | tail -1)"
fi
announce http://127.0.0.2:8766/
sleep 3
touch "$tmp/mock/down"
wait_for "$trace" '"followed"' 60 || fail "the dashboard did not follow its server to the new address"
wait_for "$trace" '127\.0\.0\.2.*"connected"' 15 || fail "no dashboard at the new address"
wait_for "$tmp/mock2/reports" '^loaded:' 15 || fail "the page at the new address did not load"
if [[ $session == cage ]]; then
  grep -q '"kiosk":true,"server":"http://127.0.0.2:8766/"' "$trace" \
    || fail "the wall screen did not stay one at the new address: $(grep '"connected"' "$trace" | tail -1)"
  ! grep -q '"kind":"notice"' <(sed -n '/"followed"/,$p' "$trace") || fail "the move asked again to be a wall screen"
fi
main=$(xdotool search --onlyvisible --name '^Tiedenwerk$' | head -1)
ok "the dashboard follows its server to a new address with the same key"

xdotool windowclose "$main"
for ((n = 0; n < 20; n++)); do kill -0 "$app_pid" 2>/dev/null || break; sleep 0.25; done
kill -0 "$app_pid" 2>/dev/null && fail "closing the dashboard did not quit the app"
ok "closing the dashboard quits"

# The rolling log (§9): in the app's log folder, without secrets.
log=$tmp/home/.local/share/de.tiedenwerk.desktop/logs/tiedenwerk.log
[[ -s $log ]] || fail "no log at $log"
grep -q ' sheet {"url":"http://127.0.0.1:8767/"}' "$log" || fail "the log lost the sheet's address: $(grep ' sheet ' "$log" | head -2)"
! grep -q '?same\|?opened\|?left' "$log" || fail "the log kept a query string: $(grep -m1 '?same\|?opened\|?left' "$log")"
! grep -q 4711 "$log" || fail "the PIN is in the log"
grep -q ' started-after-crash {"status":' "$log" || fail "the crash is not in the log"
ok "the log is in the app's folder: addresses without queries, no PIN, crashes noted"

# Connect, waiting for its saved server (now 127.0.0.2, gone): an
# announcement alone changes nothing; an address is taken only when exactly
# one proves the pinned key (a relay next to the real server makes two).
kill "$announce_pid"
rm -f "$tmp/mock/down"
mkdir -p "$tmp/mock4" "$tmp/mock5"
cp "$tmp/mock2/identity-key" "$tmp/mock4/identity-key"
cp "$tmp/mock2/identity-key" "$tmp/mock5/identity-key"
TIEDENWERK_MOCK_STATE=$tmp/mock4 TIEDENWERK_MOCK_HOST=127.0.0.4 python3 desktop/dev/mock-server.py 2>"$tmp/mock4.log" &
mock4_pid=$!
TIEDENWERK_MOCK_STATE=$tmp/mock5 TIEDENWERK_MOCK_HOST=127.0.0.5 python3 desktop/dev/mock-server.py 2>"$tmp/mock5.log" &
mock5_pid=$!
# The announcers read the key from 127.0.0.1 (the old key, which mock2,
# 4 and 5 carry), then that one goes quiet too.
announced=$(count "$tmp/announce.log" 'on port')
announce http://127.0.0.3:8766/ Impostor; impostor_pid=$announce_pid
announce http://127.0.0.4:8766/ "Tiedenwerk A"; a_pid=$announce_pid
announce http://127.0.0.5:8766/ "Tiedenwerk B"; b_pid=$announce_pid
wait_for "$tmp/announce.log" 'on port' 20 $((announced + 3)) || fail "the announcers did not start: $(tail -3 "$tmp/announce.log")"
touch "$tmp/mock/down" "$tmp/mock2/down"
pin_before=$(cat "$(find "$tmp/config" -name server-identity)")
refused=$(count "$trace" '"follow-refused"')
launch
wait_for "$trace" '"follow-ambiguous"' 60 || fail "two addresses proving the key were not refused"
wait_for "$trace" '"follow-refused"' 1 $((refused + 1)) || fail "the impostor was not checked from Connect"
[[ $(cat "$(find "$tmp/config" -name server-identity)") == "$pin_before" ]] || fail "Connect changed the pinned server"
! grep -q '"from":"connect"' "$trace" || fail "Connect followed while two addresses proved the key"
ok "Connect: an announcement alone changes nothing; two addresses proving the key, none is taken"
kill "$b_pid"
wait_for "$trace" '"from":"connect"' 40 || fail "Connect did not follow the one address proving the key"
grep '"from":"connect"' "$trace" | grep -q '127\.0\.0\.4' || fail "Connect followed the wrong one: $(grep '"from":"connect"' "$trace")"
wait_for "$tmp/mock4/reports" '^loaded:' 20 || fail "the page at the followed address did not load"
grep -q '^GET /' "$tmp/mock3/reports" 2>/dev/null && fail "the impostor's page was opened"
ok "Connect follows the one address proving the pinned key"

# Stopping the supervisor stops the app.
child=$(app_child)
kill "$app_pid"
for ((n = 0; n < 20; n++)); do kill -0 "$child" 2>/dev/null || break; sleep 0.25; done
kill -0 "$child" 2>/dev/null && fail "the app outlived its supervisor"
ok "the app ends with its supervisor"

# Three crashes in five minutes: the next start waits with a message.
launch
for ((n = 1; n <= 3; n++)); do
  for ((w = 0; w < 40; w++)); do child=$(app_child); [[ -n $child ]] && break; sleep 0.25; done
  sleep 3
  kill -9 "$child"
  for ((w = 0; w < 20; w++)); do [[ $(app_child) != "$child" ]] && break; sleep 0.25; done
done
wait_for "$trace" '"crash-waiting"' 20 || fail "three crashes did not bring the message"
sleep 2; shot crashed
setup=$(xdotool search --onlyvisible --name '^Tiedenwerk$' | head -1)
[[ -n $setup ]] || fail "no window with the message"
xdotool windowactivate --sync "$setup" key Return
wait_for "$trace" '"restart"' 10 || fail "Restart did not restart"
connected=$(count "$trace" '"connected"')
wait_for "$trace" '"connected"' 30 $((connected + 1)) || fail "the app did not connect after Restart"
ok "three crashes in five minutes: a message with Restart, which starts it again"
pkill -f "/${binary##*/}$"
echo "$pass checks passed ($session)"
