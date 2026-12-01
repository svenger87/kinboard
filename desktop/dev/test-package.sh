#!/usr/bin/env bash
# A built Linux package, .deb or .AppImage (RFC-025 §9): the release binary
# inside it starts under its supervisor, connects, shows the dashboard with
# its bridge, and writes its log. The test trace exists only in debug
# builds, so this is the smoke part; test-shell.sh is the rest.
#   bash desktop/dev/test-package.sh <package>   (from the repository root,
#   in a display: xvfb-run -a bash desktop/dev/test-package.sh …)
set -euo pipefail
package=${1:?Pass the path to a .deb or .AppImage}
tmp=$(mktemp -d)
cleanup() {
  kill ${app_pid:-} ${mock_pid:-} ${wm_pid:-} 2>/dev/null || true
  pkill -f "^$tmp/" 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok   $*"; }

case $package in
  *.deb)
    dpkg-deb -x "$package" "$tmp/pkg"
    binary=$tmp/pkg/usr/bin/tiedenwerk-desktop
    depends=$(dpkg-deb -f "$package" Depends)
    [[ $depends == *libwebkit2gtk-4.1* ]] || fail "the package does not depend on WebKitGTK 4.1: $depends"
    entry=$(find "$tmp/pkg/usr/share/applications" -name '*.desktop' | head -1)
    [[ -n $entry ]] && grep -q '^Exec=tiedenwerk-desktop' "$entry" || fail "no desktop entry starting the app"
    ok "the .deb depends on WebKitGTK 4.1 and has a desktop entry"
    run=("$binary")
    ;;
  *.AppImage)
    cp "$package" "$tmp/app.AppImage"; chmod +x "$tmp/app.AppImage"
    # No FUSE needed: the AppImage unpacks itself and runs from there.
    run=(env APPIMAGE_EXTRACT_AND_RUN=1 "$tmp/app.AppImage")
    ;;
  *) fail "not a .deb or .AppImage: $package" ;;
esac

export TIEDENWERK_MOCK_STATE=$tmp/mock
mkdir -p "$tmp/mock" "$tmp/home"
python3 desktop/dev/mock-server.py 2>/dev/null &
mock_pid=$!
xfwm4 --replace >/dev/null 2>&1 &
wm_pid=$!
HOME=$tmp/home XDG_CONFIG_HOME=$tmp/config XDG_DATA_HOME=$tmp/data TMPDIR=$tmp \
  WEBKIT_DISABLE_DMABUF_RENDERER=1 "${run[@]}" >"$tmp/app.log" 2>&1 &
app_pid=$!
setup=$(timeout 60 xdotool search --sync --onlyvisible --name '^Tiedenwerk$' | head -1) || true
[[ -n $setup ]] || fail "no window: $(tail -5 "$tmp/app.log")"
sleep 1
xdotool windowactivate --sync "$setup" type --clearmodifiers 'http://127.0.0.1:8766'
xdotool key Return
for ((n = 0; n < 60; n++)); do grep -q '^loaded:' "$tmp/mock/reports" 2>/dev/null && break; sleep 0.25; done
grep -q '^hello:' "$tmp/mock/reports" || fail "the packaged app did not open the server page with its bridge"
ok "the packaged app connects and the bridge answers"

# The supervisor and the app: two processes running the package's binary
# (an AppImage runs it from where it unpacked itself, also under $tmp).
procs=0
for exe in /proc/[0-9]*/exe; do
  target=$(readlink "$exe" 2>/dev/null) || continue
  [[ $target == "$tmp"/*/tiedenwerk-desktop ]] && procs=$((procs + 1))
done
(( procs == 2 )) || fail "expected the supervisor and the app, found $procs processes"
ok "the app runs under its supervisor"

log=$tmp/data/de.tiedenwerk.desktop/logs/tiedenwerk.log
[[ -s $log ]] || fail "no log at $log"
grep -q ' started {"os":"linux"' "$log" || fail "the log has no start: $(head -3 "$log")"
grep -q ' connected {"kiosk":false,"server":"http://127.0.0.1:8766/"}' "$log" || fail "the log has no connection: $(tail -3 "$log")"
ok "the release build writes its log"
