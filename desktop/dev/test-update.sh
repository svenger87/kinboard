#!/usr/bin/env bash
# An update end to end (RFC-025 §9), with a release AppImage: the old build
# finds a signed newer one, installs it over its own file and starts again
# as the new version.
#
#   bash desktop/dev/test-update.sh <old.AppImage> <new.AppImage> window|wall
#
# Both builds trust a throwaway key and read http://<this-machine>:8790/
# latest.json (see the README's "Testing an update"); the new one must be
# served there. window: the question, answered yes. wall: under Cage, no
# question; it installs in the night window from the display policy once
# nobody has touched it for ten minutes (so this takes about twelve).
set -euo pipefail
old=${1:?old AppImage} new=${2:?new AppImage} mode=${3:?window or wall}
tmp=$(mktemp -d)
cleanup() {
  kill ${mock_pid:-} ${wm_pid:-} 2>/dev/null || true
  for exe in /proc/[0-9]*/exe; do
    [[ $(readlink "$exe" 2>/dev/null) == "$tmp"/* ]] && kill "$(basename "$(dirname "$exe")")" 2>/dev/null
  done
  rm -rf "$tmp"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; echo "--- log"; cat "$log" 2>/dev/null | tail -15; exit 1; }
ok() { echo "ok   $*"; }
wait_log() { for ((n = 0; n < $2 * 4; n++)); do grep -q "$1" "$log" 2>/dev/null && return 0; sleep 0.25; done; return 1; }

cp "$old" "$tmp/Tiedenwerk.AppImage"; chmod +x "$tmp/Tiedenwerk.AppImage"
log=$tmp/data/de.tiedenwerk.desktop/logs/tiedenwerk.log
export TIEDENWERK_MOCK_STATE=$tmp/mock
mkdir -p "$tmp/mock" "$tmp/home"
python3 desktop/dev/mock-server.py 2>/dev/null &
mock_pid=$!
# A window manager either way (xdotool activates windows through it); the
# app takes "Cage" from the session variable, as test-shell.sh does.
xfwm4 --replace >/dev/null 2>&1 &
wm_pid=$!
desktop_env=XFCE
[[ $mode == wall ]] && desktop_env=cage
HOME=$tmp/home XDG_CONFIG_HOME=$tmp/config XDG_DATA_HOME=$tmp/data TMPDIR=$tmp XDG_CURRENT_DESKTOP=$desktop_env \
  APPIMAGE_EXTRACT_AND_RUN=1 WEBKIT_DISABLE_DMABUF_RENDERER=1 "$tmp/Tiedenwerk.AppImage" >"$tmp/app.log" 2>&1 &
setup=$(timeout 60 xdotool search --sync --onlyvisible --name '^Tiedenwerk$' | head -1) || true
[[ -n $setup ]] || fail "no window"
sleep 1
xdotool windowactivate --sync "$setup" type --clearmodifiers 'http://127.0.0.1:8766'
xdotool key Return
wait_log ' connected ' 30 || fail "did not connect"
wait_log ' started {"os":"linux","version":"1.0.0"}' 1 || fail "not the old version"
ok "1.0.0 connects"

if [[ $mode == window ]]; then
  # Thirty seconds after connecting it checks; a window asks.
  wait_log 'update-available' 60 || fail "no question about the update"
  main=$(xdotool search --onlyvisible --name '^Tiedenwerk$' | head -1)
  sleep 1
  xdotool windowactivate --sync "$main" key Return
  ok "a window asks before installing"
else
  # A wall screen (a yes here, as someone setting it up would), its night
  # window around now; then nobody touches it.
  echo kiosk >"$tmp/mock/cmd"
  wait_log '"kind":"notice"' 10 || fail "becoming a wall screen did not ask"
  main=$(xdotool search --onlyvisible --name '^Tiedenwerk$' | head -1)
  xdotool windowactivate --sync "$main" key Return
  wait_log ' wall-screen-confirmed ' 10 || fail "not a wall screen"
  from=$(date -u -d '-1 minute' +%H:%M) to=$(date -u -d '+1 hour' +%H:%M)
  echo "policy:{\"night\":\"clock\",\"from\":\"$from\",\"to\":\"$to\",\"timeZone\":\"UTC\",\"dayOffAfter\":null}" >"$tmp/mock/cmd"
  wait_log ' update-waiting {"version":"1.0.1"}' 90 || fail "the wall screen did not find the update"
  ! grep -q 'update-available' "$log" || fail "a wall screen asked about the update"
  ok "a wall screen finds the update and waits, without asking"
  wait_log ' update-installing ' 900 || fail "no install within fifteen minutes of quiet"
  ok "it installs once nobody has touched it for ten minutes, in its night window"
fi

wait_log ' started {"os":"linux","version":"1.0.1"}' 120 || fail "1.0.1 did not start"
cmp -s "$tmp/Tiedenwerk.AppImage" "$new" || fail "the AppImage on disk is not the new one"
ok "1.0.1 replaced the AppImage and started"
for ((n = 0; n < 120; n++)); do sed -n '/"version":"1.0.1"/,$p' "$log" | grep -q ' connected ' && break; sleep 0.25; done
sed -n '/"version":"1.0.1"/,$p' "$log" | grep -q ' connected ' || fail "1.0.1 did not connect by itself"
ok "1.0.1 connects to the same server by itself"
