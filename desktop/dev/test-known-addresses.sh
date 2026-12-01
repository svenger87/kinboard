#!/usr/bin/env bash
# The server's own addresses (RFC-025 §3.5, #627): found again where the home
# network's mDNS search can't reach (a tailnet), with no announcement at all.
#   cd desktop/src-tauri && cargo build && cd ../..
#   dbus-run-session -- xvfb-run -a -s '-screen 0 1280x800x24' bash desktop/dev/test-known-addresses.sh
# Three disposable servers: home (127.0.0.1) and its other address
# (127.0.0.7) share a key; 127.0.0.6 is a listed address where another
# machine now answers. Nothing announces itself.
set -euo pipefail

binary=${TIEDENWERK_TEST_BINARY:-desktop/src-tauri/target/debug/tiedenwerk-desktop}
tmp=$(mktemp -d)
trace=$tmp/trace.jsonl
pass=0

cleanup() {
  kill "${app_pid:-}" "${home_pid:-}" "${other_pid:-}" "${impostor_pid:-}" 2>/dev/null || true
  pkill -f "/${binary##*/}$" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  echo "--- trace" >&2; cat "$trace" >&2 2>/dev/null || true
  exit 1
}
ok() { pass=$((pass + 1)); echo "ok   $*"; }
count() { local c; c=$(grep -c -- "$2" "$1" 2>/dev/null) || true; echo "${c:-0}"; }
wait_for() { # file pattern seconds [minimum count]
  local need=${4:-1}
  for ((n = 0; n < $3 * 4; n++)); do
    (( $(count "$1" "$2") >= need )) && return 0
    sleep 0.25
  done
  return 1
}
mock() { # name host [addresses]
  mkdir -p "$tmp/$1"
  TIEDENWERK_MOCK_STATE=$tmp/$1 TIEDENWERK_MOCK_HOST=$2 TIEDENWERK_MOCK_ADDRESSES=${3:-} \
    python3 desktop/dev/mock-server.py 2>"$tmp/$1.log" &
}
launch() {
  HOME=$tmp/home XDG_CONFIG_HOME=$tmp/config TIEDENWERK_TEST_TRACE=$trace XDG_CURRENT_DESKTOP=GNOME \
    TIEDENWERK_RADAR_PORT=$tmp/no-radar \
    WEBKIT_DISABLE_DMABUF_RENDERER=1 LIBGL_ALWAYS_SOFTWARE=1 "$binary" >>"$tmp/app.log" 2>&1 &
  app_pid=$!
}
quit() {
  kill "$app_pid" 2>/dev/null || true
  for ((n = 0; n < 20; n++)); do pgrep -f "/${binary##*/}$" >/dev/null || return 0; sleep 0.25; done
  pkill -9 -f "/${binary##*/}$" || true
}

# Home lists its tailnet-style addresses: first the one another machine now
# answers at, then its own second one.
mock home 127.0.0.1 "http://127.0.0.6:8766/,http://127.0.0.7:8766/"
home_pid=$!
sleep 1
curl -sf -m 5 http://127.0.0.1:8766/api/health >/dev/null || fail "the home mock did not start: $(cat "$tmp/home.log")"
# Its key is made on the first identity request.
curl -sf -m 5 "http://127.0.0.1:8766/api/desktop/identity?challenge=AAAAAAAAAAAAAAAAAAAAAAAA" >/dev/null
mkdir -p "$tmp/other"
cp "$tmp/home/identity-key" "$tmp/other/identity-key"

# The saved server: Connect reconnects to it by itself.
mkdir -p "$tmp/home" "$tmp/config/de.tiedenwerk.desktop"
echo "http://127.0.0.1:8766/" >"$tmp/config/de.tiedenwerk.desktop/server-url"
launch
wait_for "$trace" '"connected"' 20 || fail "did not connect to the saved server"
wait_for "$trace" '{"count":2},"event":"addresses-kept"' 15 || fail "the server's addresses were not kept"
kept=$tmp/config/de.tiedenwerk.desktop/server-addresses
[[ $(sed -n 1p "$kept") == "$(cut -d' ' -f2 "$tmp/config/de.tiedenwerk.desktop/server-identity")" ]] \
  || fail "the kept list does not name the pinned key: $(cat "$kept")"
[[ $(sed -n '2,$p' "$kept" | paste -sd' ') == "http://127.0.0.6:8766/ http://127.0.0.7:8766/" ]] \
  || fail "the kept list is not the server's: $(cat "$kept")"
ok "the pinned server's signed list of addresses is kept, under its key"

# Another machine answers at the first listed address. Home goes quiet.
mock impostor 127.0.0.6
impostor_pid=$!
sleep 1
touch "$tmp/home/down"
wait_for "$trace" '127\.0\.0\.6.*"why":"key"' 60 || fail "the listed address with another key was never checked"
! grep -q '"followed"' "$trace" || fail "the dashboard followed an address with another key"
grep -q '^GET / ' "$tmp/impostor/reports" 2>/dev/null && fail "the impostor's page was opened"
ok "a listed address where another key answers is not followed"

# Home's second address comes up (its key): the dashboard follows it there.
mock other 127.0.0.7 "http://127.0.0.6:8766/,http://127.0.0.1:8766/"
other_pid=$!
wait_for "$trace" '"url":"http://127.0.0.7:8766/"},"event":"follow-known"' 60 \
  || fail "the dashboard did not follow its server to its listed address"
wait_for "$trace" '127\.0\.0\.7.*"connected"' 15 || fail "no dashboard at the listed address"
wait_for "$tmp/other/reports" '^loaded:' 15 || fail "the page at the listed address did not load"
grep -q '^http://127.0.0.7:8766 ' "$tmp/config/de.tiedenwerk.desktop/server-identity" \
  || fail "the pin did not move: $(cat "$tmp/config/de.tiedenwerk.desktop/server-identity")"
grep -q '^loaded:' "$tmp/impostor/reports" 2>/dev/null && fail "the impostor's page was loaded"
wait_for "$kept" '127\.0\.0\.1' 15 || fail "the list from the new address was not kept: $(cat "$kept")"
ok "the dashboard follows its server to a listed address that proves the key (no announcement)"

# Connect, waiting for the saved server (now 127.0.0.7, gone): the list it
# kept from there leads back to 127.0.0.1.
quit
touch "$tmp/other/down"
rm "$tmp/home/down"
before=$(count "$trace" '"connected"')
launch
wait_for "$trace" '"from":"connect"' 60 || fail "Connect did not follow to a listed address"
grep '"from":"connect"' "$trace" | grep -q '127\.0\.0\.1' || fail "Connect followed the wrong one: $(grep '"from":"connect"' "$trace")"
wait_for "$trace" '"connected"' 20 $((before + 1)) || fail "no dashboard after following from Connect"
ok "Connect follows its saved server to a listed address"

quit
echo "$pass checks passed"
