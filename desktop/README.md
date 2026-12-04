# Tiedenwerk desktop

The desktop app of RFC-025. The shell (phase 1): everything it shows sits in
one window:

- **Connect** (first start): the server's address, checked against
  `/api/health` (1.18 or newer). On later starts the saved server opens
  directly, or a calm "Reconnecting to …" screen keeps trying.
- **The dashboard window**: the server's page (webview `page`) and the app's
  overlay over it (webview `overlay`, bundled): the reconnect notice while
  the server is away (the last screen stays), the app menu (Ctrl+,), and the
  bar of the link sheet.
- **Links** (§6.2): the server's own pages stay in the window, new-tab ones
  too. Other sites open in a sheet inside the window (webview `sheet`, no
  bridge) under a bar with the site's name and a large ✕; in a window also
  "Open in browser". Strict links (app menu, wall screen) stop them.
  `mailto:`/`tel:` go to the system in a window and nowhere on a wall
  screen; nothing is downloaded on a wall screen.
- **Modes**: the device's `is_kiosk` flag, through the bridge, picks the wall
  screen (fullscreen, on top) or a window; the last mode is restored at the
  next start. Linux allows the wall screen only under Cage and otherwise
  answers `kiosk-needs-cage`, which the webapp explains once. F11 toggles
  fullscreen in a window. The first wall-screen start turns autostart on
  unless someone has chosen.
- **The bridge** (§4): `hello`, `setMode`, `setZoom`, `reload` on the
  connected origin only, checked by origin, webview and a per-connection
  token. The app's keys and the sheet's links use two internal messages.
- **Whose page it is** (§4): the server signs a challenge with its identity
  key; the app keeps the first key per server and checks it at connect, on
  every page load and on every connection check. A changed key closes the
  dashboard and Connect asks ("Trust the new key" / "Change server"). The
  first wall-screen switch for a server is confirmed in the overlay, on the
  PC.
- **Leaving a wall screen** (§5.4): the menu, Ctrl+Shift+Q and "Change
  server" ask for the family's Settings PIN on the overlay's number pad.
  The app checks it with the server (`/api/desktop/pin`) and keeps a right
  one as an Argon2id hash for when the server is away; without a PIN, a
  confirm. No file chooser on a wall screen (WebKitGTK natively, a script in
  every frame on both).
- **Staying awake** (§7.3): a wall screen keeps the display and the
  system awake (Windows' execution state, logind's inhibitor, `caffeinate`);
  a window doesn't. When it may sleep is the display policy below.
- The app's screens speak English, German, French and Chinese, after the
  system's language.

Added in the later phases:

- **The five-tap corner** (§5.4): five taps in the top-left corner within
  three seconds open the app menu, the way in on a touch-only screen (PIN
  first on a wall screen; `bridge.js`).
- **Match my layout** (§5.2): the page is zoomed so the running layout's
  design size fits the screen whole (`zoom.rs`), and a PC with two screens
  picks the one a wall screen fills (`monitor.rs`).
- **Windows lockdown** (§6.1): on a wall screen a keyboard hook swallows the
  keys that lead out of the app (the Windows key, Alt+Tab, Alt+F4, …);
  Ctrl+Alt+Del stays the way out (`keyhook.rs`).
- **The watchdog** (§7.5): a crashed app is restarted, a hung page reloaded,
  a frozen app ended and started again (`watchdog.rs`).
- **Presence** (§7.1): an HLK-LD2410 radar on a USB serial adapter is found
  and read on a wall screen, and reported to the server (`radar.rs`).
- **The display policy** (§7.2): at night the display is off (a touch wakes
  it), shows the dim night clock, or follows the day's rules; by day it goes
  off after the device's delay without anyone there, if a radar is plugged
  in. The rules come from the server per device (`display.rs`).

## Run locally

Install the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/)
for the target platform. Then:

```sh
cd desktop/src-tauri
cargo run
```

For a disposable connection test, run `python3 desktop/dev/mock-server.py`
from the repository root and enter `http://127.0.0.1:8766`; `:8767` plays
another site. Use
`XDG_CONFIG_HOME` pointing at a temporary directory to avoid saving a mock
address in your normal desktop profile. The mock page verifies that a remote
page cannot call a setup-only native command and can call its scoped bridge.
On Linux, the automated check (18 checks; debug build, it reads a trace the
app writes only in debug builds):

```sh
cd desktop/src-tauri && cargo build && cd ../..
dbus-run-session -- xvfb-run -a -s '-screen 0 1280x800x24' bash desktop/dev/test-shell.sh cage
dbus-run-session -- xvfb-run -a -s '-screen 0 1280x800x24' bash desktop/dev/test-shell.sh plain
```

`cage` pretends to be a Cage session (the wall screen is allowed); `plain`
is a desktop session, where it must be refused.

On Windows (17 checks), cross-built on Linux, without waiting for CI. Needs `clang`, `lld`
and `llvm`, `rustup target add x86_64-pc-windows-msvc` and
`cargo install cargo-xwin`:

```sh
cd desktop/src-tauri && cargo xwin build --target x86_64-pc-windows-msvc && cd ../..
TIEDENWERK_MOCK_HOST=<this machine's LAN IP> python3 desktop/dev/mock-server.py
```

Copy `target/x86_64-pc-windows-msvc/debug/tiedenwerk-desktop.exe` and
`dev/test-windows.ps1` to the Windows PC and run the script *in the signed-in
session* (a window started over SSH never reaches the screen), e.g. as a
one-off scheduled task with `/IT`; the script's header has the command line.
It cleans up the app's settings and login entries before and after.

## Private Linux package check

From `desktop/`, build a Debian package with the pinned Tauri CLI:

```sh
npx --yes @tauri-apps/cli@2.13.0 build --bundles deb,appimage
```

The packages are written to `src-tauri/target/release/bundle/{deb,appimage}/`. From the
repository root, `bash desktop/dev/test-package.sh <path-to-deb-or-AppImage>` extracts it and
checks in a virtual display that the packaged app connects and the bridge
answers. `sha256sum` prints
its checksum for a private handoff.

## Updates

The native menu can check for updates. A connected window also checks
shortly after opening and daily while it stays open, and asks; a wall
screen checks every six hours and installs in its night window. The server
page has no permission to call the updater. No updates for a 0.x build
(every local build: `tauri.conf.json` says 0.x) or a `.deb` install, which
is updated through its package.

The app trusts the public key in `tauri.conf.json` and reads
`https://github.com/svenger87/tiedenwerk/releases/latest/download/latest.json`:
the newest published, non-pre-release release of this repository. The
private signing key lives outside the repository, in the
`TAURI_SIGNING_PRIVATE_KEY` Actions secret (and
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if it has one), with an offline copy.
Losing it means no installed app can be updated again.

### Releases

`.github/workflows/desktop.yml`, called by `docker.yml` after its `release`
job for every version tag:

- builds at the tag's version (`v1.50.0` → 1.50.0): the AppImage on Ubuntu
  22.04 (its glibc and everything newer), the `.deb` for stable tags only
  (Debian orders `1.50.0-rc.1` after `1.50.0`), the NSIS installer on
  Windows, and on macOS one universal app (Apple silicon and Intel) as a
  `.dmg` and its update archive, ad-hoc signed (`signingIdentity` "-": no
  Apple certificate, so Gatekeeper asks once). The macOS job also starts
  the app on the runner's screen against `dev/mock-server.py` (it must
  connect, and refuse wall-screen mode: macOS is a window app);
- checks every signature against the key in `tauri.conf.json`
  (`dev/verify-update-signature.py`), so a wrong secret fails the run
  instead of shipping packages no app accepts;
- writes `latest.json` (`dev/make-update-manifest.py`; the AppImage, the
  installer and the macOS archive, listed for `darwin-aarch64` and
  `darwin-x86_64`) and `SHA256SUMS-desktop`, and attaches everything to the
  tag's release, a draft included. A re-run replaces its own files.

So a release candidate carries packages to test by hand but reaches no
installed app, and a stable release reaches them once it is published. Run
by hand, the workflow builds and checks at a 0.x version and publishes
nothing; on macOS it then also runs an update end to end (1.0.0 to 1.0.1,
a throwaway key and a manifest on the runner).

## Testing an update

An update end to end, without the project's key or GitHub: make a
throwaway key (`npx @tauri-apps/cli@2.13.0 signer generate --ci -p "" -w
test.key`), then build an old and a new version that trust it and read a
local manifest, with the key in `TAURI_SIGNING_PRIVATE_KEY`:

```sh
cfg='{"version":"1.0.0","bundle":{"createUpdaterArtifacts":true},"plugins":{"updater":{
  "pubkey":"<test.key.pub>","endpoints":["http://<this-machine>:8790/latest.json"],
  "dangerousInsecureTransportProtocol":true}}}'
```

(and the same with `1.0.1`; `--bundles appimage`, and `nsis` with the
cross-build arguments below). Serve the new packages and a `latest.json`
naming them (`linux-x86_64-appimage`, `windows-x86_64-nsis`, each with its
`.sig` contents) on that address; `make-update-manifest.py` insists on https,
so write this one by hand. Then:

- `bash desktop/dev/test-update.sh <old.AppImage> <new.AppImage> window` (in a
  display): asked, installed over the AppImage, 1.0.1 starts and reconnects.
  `wall` instead: under "Cage", no question, installed in the night window
  once nobody has touched the screen for ten minutes (about twelve minutes).
- `dev/test-win-update.ps1` on a Windows PC: the same through NSIS, from an
  installed 1.0.0; it uninstalls and removes its settings afterwards.

The app's version is the one in `tauri.conf.json` (the updater's), which a
build may override; updates stay off while it starts with `0.`.

## Windows installer

Cross-built here (needs `nsis` and `cargo-xwin`), from `desktop/`:

```sh
npx --yes @tauri-apps/cli@2.13.0 build --runner cargo-xwin \
  --target x86_64-pc-windows-msvc --bundles nsis
```

The installer is per-user (updates at night need no permission prompt).
After a normal install it asks whether to use the PC as a wall screen
(`/WALLSCREEN` answers yes without asking; an update never asks): the touch
keyboard then appears on a tap and swipes from the screen edges open
nothing (the one machine-wide policy, one Windows permission prompt).
Uninstalling puts both back as they were (`src-tauri/windows/hooks.nsh`).
`dev/test-installer.ps1` installs, updates and uninstalls on a Windows PC and
checks that every setting ends as it began; run it elevated in the signed-in
session (its header has the command line).

## The contract between webapp and app

The wall-screen additions to the bridge (RFC-025 §4, §7). Section numbers
below are RFC-025's.

Page → app (all through `window.__TIEDENWERK_DESKTOP__`, token-checked):

- `displayPolicy(policy)`, sent on every load and on every change:
  ```ts
  {
    night: "off" | "clock" | "normal", // off: the display sleeps; clock: stays on (the page shows the dim night clock); normal: as by day
    from: "HH:MM", to: "HH:MM",       // the night's window, local to timeZone (the family's bedtime unless the device has its own)
    timeZone: string,                 // IANA, the family's
    dayOffAfter: number | null,       // seconds without presence before the display sleeps by day; null = always on by day
  }
  ```
  The app keeps the last policy (file) so it works while the page doesn't.
- `matchLayout({ width, height } | null)`: the running layout's design
  size; the app zooms so that it fits the viewport whole (§5.2) and
  re-applies on resize and rotation. `null` = zoom 1.
- `exitApp()`, `leaveFullscreen()`: the app opens its own PIN prompt
  (lock.rs) and does it after a right PIN; resolve at once with `"asked"`.
  A page can't skip the PIN (RFC-025 §11: "exitApp without the PIN refused").
- `hello()` capabilities gain `display`, `layout`, `exit`, `presence`.

App → server: presence from the radar, `POST /api/presence` with the
dashboard's session cookie (as `/api/desktop/pin`), `{ presence, distance }`
— no `device_id`: with the cookie (and no `Authorization` header) a missing
`device_id` means the session's own device, and a different one is refused
(401, like a bad token). The page keeps getting presence the way it does now
(live from the server). The bearer-token path (a presence sensor of its own)
is unchanged and still needs `device_id`.
