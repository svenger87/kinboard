# RFC-025 — Tiedenwerk for the desktop: one app for the wall screen and the PC

| | |
|---|---|
| **Status** | Approved 2026-11-29; built from 2026-11-30, shipped with the launch release, 1.50.0 (#614) (Windows, Linux; macOS as a window-only beta). Decided with the owner: §2. Proposed after the builder check: §2a. Open: §12. System notifications added 2026-12-01: §14 (#620) |
| **Date** | 2026-11-29 |
| **Depends on** | [RFC-022](022-home-designer.md) (designed layouts, the kiosk flag, the reported screen size), [RFC-021](021-idle-screen.md) (bedtime, night), RFC-023/024 (the server it connects to). Nothing in them has to change |

## 1. Why

A wall screen today is assembled by hand. On the reference Windows box
([Kiosk on Windows 11](../wiki/Kiosk-Windows-11-Mele-4C.md)): Edge in kiosk
mode, a Python script for the presence radar behind a hidden VBS wrapper,
four scheduled tasks for start, presence, night and morning, `powercfg`,
Edge policies and registry keys for the touch keyboard. On Linux
([Kiosk on Linux](../wiki/Kiosk-Linux-Guidance.md)): Cage, Firefox and an
on-screen keyboard that needs its own bridge. Each step can be got wrong,
and families do get them wrong.

And a browser is the wrong thing on a wall:

- **children get out.** A swipe from the edge opens the taskbar, the
  notification centre or the widgets; from there, all of Windows.
- **links leave the app.** A tap on a link in a recipe or a weather
  credit opens a new Edge window over the dashboard, and nobody on the
  sofa knows how to close it.
- **the layout is not what the family drew.** A layout (RFC-022) is
  designed at a size in CSS pixels and rescaled to the size the screen
  reports. Windows' display scaling changes that size: a 1080p panel at
  125 % reports 1536×864, and boxes the family placed are rescaled or
  dropped.

The goal: **install, connect, done.** One installer turns a PC into a wall
screen that shows exactly the layout the family designed, that children
can't leave, that sleeps at night and wakes when someone walks up; and on
any other PC it's simply a good Tiedenwerk window.

## 2. Decided with the owner (2026-11-29)

1. **Tauri**, desktop platforms first; ready **before the Tiedenwerk launch**.
2. **The family's designed layouts must render exactly** as the designer
   shows them. That is the measure of success.
3. **The kiosk flag decides the window.** A device flagged as a wall screen
   (`is_kiosk`, Settings → Devices) runs fullscreen; any other device runs
   in a normal window. **A way to leave the app** exists (§5.4).
4. **The app takes over the whole kiosk chain on a wall screen:** presence
   radar, display on and off, the night, staying awake, autostart, restart
   after a crash (§7).
5. **What a wall screen must stop doing:** letting children open the taskbar
   and use Windows; opening a new browser window for a tapped link.
6. **Lockdown in the first version is app-level** (§6). A dedicated Windows
   user with Tiedenwerk as its shell is a later release (§13).
7. **Unsigned at launch.** The install guide explains Windows' SmartScreen
   and macOS's Gatekeeper warnings; each release lists SHA-256 sums.
8. **Platforms at launch: Windows x64 and Linux x86_64.** Raspberry Pi
   later ("too slow; Pis are fading next to cheap x86 boxes").
9. **Approach A** (§3.1), **with a trial first** (§10, phase 0), and this
   RFC before any code.
10. **A screen whose shape differs from the layout's is drawn exact, with
    bars:** the layout at its design proportions, as large as fits, centred,
    the spare side filled with the background colour; nothing moved or
    dropped. "Exact" also covers what is inside the boxes (text wrapping and
    clipping), and that is what the WebKitGTK trial is judged on (§11).
11. **Linux wall screens at launch: under Cage only.** GNOME and KDE run the
    app in window mode; the app says so if asked to be a wall screen there.
12. **Night and presence:** what a wall screen does at night is chosen per
    screen (display off, RFC-021's dim night clock, or normal); the default is
    the night clock when the family has night switched on, otherwise off.
    Presence does not wake the display at night; a touch does. By day with a
    radar, the display goes off 30 s after nobody is there, as the script does
    today, and that stays the default.

## 2a. Settled after the builder check (proposals; the owner can overturn them)

1. **Google sign-in is not done in the app.** Google refuses sign-in in
   embedded webviews (WebView2, WebKitGTK). Calendars are connected from any
   ordinary browser or phone; in the app, Settings says so instead of
   starting the flow. Strict links (§6.2) therefore need no Google exception.
2. **A wall screen requires a Settings PIN.** Switching a device to wall
   screen in the app asks for one if the family has none. The app keeps a
   slow, salted hash of it (refreshed whenever the page unlocks Settings), so
   the five-tap exit (§5.4) works while the server is unreachable.
3. **Replacing an existing screen.** After joining, the app's first start
   offers "This PC replaces …" with the family's wall screens; the chosen
   device's layout, kiosk flag, display policy and presence carry over and
   the old device row is retired. The bridge gains `deviceId` (a stable ID
   the app keeps per installation) so a reinstall or a cleared webview
   stays the same device. The Windows installer finds the hand-built chain
   (the scheduled tasks and the presence script from the kiosk guide) and
   offers to remove it, so the two never fight over the radar or the display.
4. **Presence is reported natively, not through the page.** The server
   issues the app a device-scoped presence credential (over the bridge, from
   the logged-in page, revocable with the device); the app reports
   `/api/presence` with it, so other screens and automations keep getting
   presence while the page reloads or hangs. Replaces §8.2's "session
   instead of token".
5. **Updates before the launch:** none automatic during the private test
   (builds installed by hand). The update signing key lives in the app
   repository's Actions secrets, with an offline backup the owner keeps:
   losing it strands every installed app.

## 3. The shape

### 3.1 Approaches considered

- **A — the server's page directly in the app's webview (chosen).** The
  window opens the family's server like a browser would. Login cookies,
  the service worker, the camera, live updates and storage behave as in a
  browser, because it is one. The app adds a small bridge (§4) for what a
  browser can't do. Cost: the bridge is granted at runtime to an origin the
  user typed, so it must be narrow and reviewed. Risk: the Linux engine is
  WebKitGTK, which none of our tests cover yet; hence the trial.
- **B — a local frame page with the server in an iframe (ruled out).** The
  server becomes a third party inside the frame: its cookies, service
  worker and storage are partitioned or blocked, worst in the WebKit
  engines. Logins would break.
- **C — Electron (fallback).** The same Chromium on every system, which is
  also what our test suite runs, so layouts would match everywhere. Costs
  ~100 MB per installer instead of ~10 MB and noticeably more memory on a
  small N100 box. Taken only if the trial shows WebKitGTK can't render
  layouts faithfully.

### 3.2 What runs where

| Platform | Engine | At launch |
|---|---|---|
| Windows 10/11 x64 | WebView2 (Chromium, Edge's) | Wall screen and window, fully supported |
| Linux x86_64 | WebKitGTK | Wall screen under Cage, window anywhere; fully supported if the trial passes |
| macOS (universal) | WKWebView (Safari's) | Window, **beta**: unsigned, no wall-screen testing |
| Raspberry Pi / ARM | WebKitGTK | Later (§13) |

### 3.3 A thin shell

The app holds no family data and no product logic. It works with every
server from the release it ships with on: features the server doesn't
know yet are simply absent (§8.3). It updates on its own schedule (§9),
independent of the server's version.

### 3.4 Finding the server (added 2026-11-30)

The server announces itself on the home network over mDNS/DNS-SD
(`_tiedenwerk._tcp`, TXT `v=1`, `key=` its identity key, optionally `url=`;
`webapp/image/announce.mjs`). Connect lists what it finds under "On this
network"; a tap connects as if the address had been typed, so the first
connection pins the key as before (§4). A dashboard whose server stops
answering, or Connect waiting for its saved server, searches every half
minute (Connect: every ten seconds) and follows the server to a new address
on its own, but only to one that proves the pinned key with a signed
challenge; it stays a wall screen there. An announcement is a claim: one
that names the key without proving it is ignored, and nothing announced is
ever pinned without someone tapping it.

A signed challenge proves that the key answers behind an address, not that
nothing sits in between: a machine on the home network could pass the
challenge on to the real server. Binding the signature to the address
doesn't close that (the server can only sign the Host it is sent, and a
relay sends its own). So the app follows only when exactly one other
address proves the key (a relay beside the real server, which announces
itself too, makes two, and none is followed), never from https to http,
and keeps each answering machine's records apart so one can't overwrite
another's. What remains is the exposure plain http on a home network has
anyway. The server answers only senders on its own networks (RFC 6762
§11), so it is no reflector.

The app asks from an ordinary port and servers answer it directly (legacy
unicast), so it never listens on 5353 and Windows' firewall asks nothing.
Multicast doesn't leave Docker's default bridge network: the server is found
only with host networking or its own LAN address (macvlan); otherwise the
address is typed as before.

### 3.5 Over a tailnet: the server's own addresses (added 2026-12-01, #627)

A tailnet (Tailscale, any WireGuard-style VPN) carries no multicast, and the
server answers mDNS only for senders on its own link (a tailnet interface is
a /32). A PC that reaches the server only that way types the address once;
until now, if that address stopped answering, nothing found the server again.

Three ways were weighed:

- **(a) The server names its MagicDNS name** in its identity answer. Honest
  only where the server can know it: in the all-in-one image or a compose
  stack the container usually doesn't see the host's Tailscale, so it would
  be a guess, and it's Tailscale-only. (Unraid 7's "Use Tailscale" switch
  runs Tailscale inside the container; reading its name from there could
  fill the list by itself later. Not in this change.)
- **(b) The app asks the local Tailscale client for its peers** (its local
  API) and probes each for a Tiedenwerk identity. A different interface per
  OS (a Unix socket on Linux, a named pipe on Windows, a port and token file
  on macOS), versions that change, a probe of every machine on the tailnet
  on unknown ports, and still only Tailscale. Not worth it.
- **(c) The server publishes the addresses it can be reached at, signed.**
  Server-side, works for any VPN, a reverse proxy or a second LAN, and needs
  nothing from the PC.

**Chosen: (c), with (a) folded in as one of the addresses an admin enters.**
The list is what the install says about itself:

1. `TIEDENWERK_SERVER_ADDRESSES` (comma- or space-separated origins), or,
   when that is unset, Settings → This install → "Other addresses of this
   server" (the environment wins, as for the site address);
2. `TIEDENWERK_ANNOUNCE_URL`, the address the mDNS announcement names;
3. the site address (`SITE_URL` or the one saved in Settings).

Origins only (`http(s)://host[:port]`), at most eight, loopback dropped (it
names the PC the app runs on, not the server). The identity answer carries
`addresses` and `addressesSignature`, an Ed25519 signature with the identity
key over `tiedenwerk-server-addresses-v1:<challenge>\n<addresses, one per
line>`: bound to the app's fresh challenge, so a relay on a plain-http path
can neither add its own address to the list nor replay an older one. An app
too old for the fields ignores them.

The app keeps the list from the last verified answer of the pinned server
(`server-addresses`: the key, then one address per line) and replaces it on
every verified answer, so an address an admin removes is forgotten at the next
connection check. A list stored for another key is never used. When the
current address stops answering, the app searches the home network first, as
in §3.4; when that finds nothing to follow, it tries the remembered
addresses, all at once, each with a fresh challenge, never from https to
http. The list is a set of candidates, not proof: a listed name that some day
resolves to another machine is refused like any other address with the wrong
key.

Which one is followed (security review, 2026-12-01). A machine that has
taken over a listed address (a stale LAN IP) can relay the challenge to the
real server and pass it, and over plain http then sits in the middle. So
the rules of §3.4 apply here too, with https first:

- **https wins.** Exactly one https address proving the key is followed,
  even when http addresses prove it too: a relay can't present that name's
  certificate.
- **Plain http only alone.** An http address is followed only when it is
  the one address proving the key.
- **Two or more in the same class: none.** Two https, or (without https)
  two http addresses proving the key are not followed by themselves;
  Connect keeps waiting and someone at the PC can type the address. An
  admin who lists LAN and tailnet addresses over plain http therefore gets
  a follow only while one of them is unreachable, which is the case the
  list is for (away from home).
- **No binding of the signature to the address.** Considered and left out:
  the server can only sign the Host header it receives, and a relay passes
  on the one the app sent. The devbox check shows it: through a plain TCP
  forwarder at 127.0.0.2:3078, the real server saw `Host: 127.0.0.2:3078`
  and would have signed exactly the address the app asked. A binding would
  catch only relays that rewrite Host, which an attacker doesn't, and would
  break reverse proxies that do (§3.4 says the same for announcements).

The list is public to whoever can reach the identity endpoint, like the key
itself. An install reachable from the internet shows its tailnet name there,
which Settings says next to the field.

## 4. The bridge

The webapp runs unchanged in a browser. In the app it finds
`window.__TIEDENWERK_DESKTOP__` (injected before any page script) and uses
it; without it, everything stays as today.

- **Scope.** The bridge answers only on the origin the user connected to
  (scheme, host and port exactly), granted at runtime when the server is
  chosen and replaced when it changes. A page from any other origin, a
  link sheet (§6.2) included, gets no bridge.
- **Commands, page → app** (the whole list; anything else is refused):
  `hello` (versions, capabilities), `setMode(kiosk|window)`,
  `leaveFullscreen`, `exitApp`, `setZoom(factor)`, `displayPolicy({…})`
  (§7.2), `reload`.
- **Events, app → page:** `presence(detected, distance)`,
  `displayChanged(size, orientation, scale)`, `updateReady(version)`,
  `connectivity(online)`.
- **The app's own keys and links** (§5.4, §6.2) are caught by the same
  injected script and sent as two internal messages, `shortcut(name)`
  (`menu`, `fullscreen`, `quit`) and `openLink(url)` (another site, for the
  sheet). They are not part of the page's API and use the same token.
- **Never:** file access, shell, arbitrary URLs, or settings of the
  operating system beyond the ones §6/§7 name. `exitApp` and
  `leaveFullscreen` only after the webapp's Settings PIN (§5.4): the bridge
  trusts the page, and the page asks for the PIN.
- **Whose page it is (owner, 2026-11-30).** The origin alone proves little
  over plain `http://`: whoever answers at the saved address (DNS, ARP, a new
  device on the old IP) would get the bridge. So:
  - **The server has an identity key** (Ed25519, made on first use, kept in
    the database outside PostgREST's reach). `GET /api/desktop/identity
    ?challenge=…` signs `tiedenwerk-server-identity-v1:<challenge>`.
  - **The app keeps the key from the first connection** (`<origin> <key>`)
    and checks it at every connection, every page load (the bridge answers
    only once the load is checked) and every connection check. A different
    key closes the dashboard; Connect says so and offers "Trust the new key"
    (a moved or restored server) or "Change server". A server without the
    endpoint is not accepted.
  - **The first switch to a wall screen is confirmed at the PC**, in the
    app's overlay ("Make this computer a wall screen for …?"), once per
    server. A no is refused to the page (`declined`); the webapp remembers it
    for the device until the flag is switched off and on again.
  - Limits: this catches another machine at the address, not a relay that
    passes the real server's answers through while changing the pages. That
    needs `https://`, which the app accepts as it is.
- **Review.** The bridge, its scoping and the injected script get an
  independent security review before the first public build.

## 5. The window

### 5.1 Two modes, one switch

After joining, the webapp knows its device and tells the app
`setMode(kiosk)` or `setMode(window)`. A change of the flag in Settings →
Devices switches the window at once, without a restart (the webapp
already receives device changes live). Until the page has said which, the
app starts in the mode it last ran in.

- **Wall screen:** borderless fullscreen on the chosen monitor, always on
  top, the cursor hidden after 3 s without mouse movement (back on any
  move), no scroll bars outside the app's own, no context menu, no
  pinch-zoom of the whole page, no text selection outside fields.
- **Window:** a normal resizable window; size, position and monitor
  remembered; the usual responsive Home; F11 for fullscreen.

### 5.2 Exactly the designed layout

The page already reports its viewport (`lib/device-screen.ts`); layouts
rescale from their design size to it. The app makes that size the one the
family means:

- **The viewport is the monitor, exactly:** no frame, no title bar, no
  1-pixel gaps. The trial measures it on every engine.
- **Display scaling.** Windows' scaling (and fractional scaling on Linux)
  shrinks the CSS viewport. On a wall screen the app offers **"match my
  layout"**: a zoom factor chosen so that the viewport equals the running
  layout's design size (a 1920×1080 layout on a 4K panel at 200 %: zoom
  1.0; on a 1080p panel at 125 %: zoom 0.8). Where the panel's shape
  differs from the layout's, the factor fits the layout whole and the spare
  side shows bars (§2.10), so the webapp is never asked to rescale it. The
  default for a wall screen; off for a window. The webapp sends `setZoom` with the layout's
  size; the app applies it with the engine's own zoom, so text stays sharp.
- **Rotation.** A panel turned to portrait reports its new size; the app
  re-applies size and zoom and the webapp picks the layout for that
  orientation (RFC-022's defaults per orientation), without a restart.
- **Monitor.** With more than one, the wall screen uses the one chosen in
  the app's menu (§5.3), remembered by its name and position; if it's gone,
  the primary.
- **Fidelity check.** Phase 0 renders a set of real layouts (portrait and
  landscape, every text size, the families' own from prod with consent,
  anonymised) on every engine and compares them with the designer's
  preview, box by box (§11).

### 5.3 The app's own screens

Only three, all in Tiedenwerk's look, in the four languages:

```
first start                          the app menu (wall screen: PIN first)
┌────────────────────────────┐      ┌───────────────────────────────────┐
│  [TW]  Tiedenwerk           │      │ Server   http://nas.lan:3001      │
│  Your server's address      │      │ Screen   Display 2 · 1080×1920    │
│  [ nas.lan:3001          ]  │      │ Zoom     match my layout ▾        │
│  found on this network: …   │      │ Start with the computer   [on]    │
│            [ Connect ]      │      │ [Reload] [Window] [Quit]          │
└────────────────────────────┘      └───────────────────────────────────┘

unreachable server
┌────────────────────────────────────────┐
│  [TW]  Reconnecting to nas.lan:3001…   │
│  The last screen stays until then.     │
│  [ Change server ]                     │
└────────────────────────────────────────┘
```

- **First start:** the server's address, checked against `/api/health`
  before it's saved (a clear message for "not Tiedenwerk", "too old",
  "can't reach"). Found-on-network suggestions are a nice-to-have (§12.2).
- **Unreachable:** a calm branded screen with automatic retries, never a
  browser error page. On a wall screen the last good frame stays until the
  server answers.
- **The app menu:** the server, the monitor, the zoom, autostart, reload,
  window, quit.

### 5.4 Leaving

- **In Settings** (app only): "Exit app" and "Leave fullscreen", behind the
  Settings PIN the family already has. "Leave fullscreen" turns the wall
  screen into a window until the next start, for adjusting things on the
  wall PC. The menu's "Fullscreen" (and F11) brings back the wall screen
  itself, as at start, and so does 30 minutes without input.
- **Keyboard:** Ctrl+Shift+Q asks for the PIN, then quits; Ctrl+, opens
  the app menu (PIN first on a wall screen).
- **Touch only, and the page broken:** five taps in the top-left corner
  within three seconds open the app menu with its PIN prompt (the app's
  own, so it works when the page doesn't). Without a PIN set: a confirm.
- **How the app's prompt checks the PIN (built 2026-11-30).** A number pad
  in the overlay. The app asks the server itself (`/api/desktop/pin`, with
  the dashboard's session cookie, after the server proved its identity key,
  §4), behind the same rate limit as Settings; the page never sees the PIN,
  and a right PIN opens the app's menu, not the webapp's Settings. A right
  PIN is kept as an Argon2id hash, which answers while the server is away
  (at most five wrong tries a minute here). A PC that has never seen the
  right PIN can't be left from the prompt while the server is away.
  Behind it on a wall screen: the menu (Ctrl+,), Ctrl+Shift+Q, and the
  reconnect notice's "Change server". The keys are caught only while the
  keyboard is in the dashboard itself, not in another site's frame; the
  five-tap corner is what covers that.

## 6. Lockdown (wall screen, version 1)

### 6.1 The operating system

- **Windows.** The installer offers "Use this PC as a wall screen", which
  sets the edge-swipe policy (`AllowEdgeSwipe = 0`) so swipes from the
  screen edges open nothing, and the uninstaller removes it. While the
  wall screen is in front, the app catches the Windows key, Alt+Tab,
  Alt+Esc, Alt+F4, Ctrl+Esc and Win+anything (a low-level keyboard hook,
  only in wall-screen mode). Always on top. Ctrl+Alt+Del can't be caught
  and isn't. A desktop moment after a crash or an update remains (§7.5
  keeps it short); the later dedicated wall-screen user removes it (§13).
- **Linux.** Wall screens run under Cage (§2.11): it shows one app and
  nothing else, so it is the lockdown; the app is fullscreen in it. The
  kiosk guide gets an app-based variant. Under GNOME or KDE the app runs as
  a window only.
- **macOS (beta):** fullscreen with the Dock and menu bar hidden.

### 6.2 Links

- **The server's own pages** stay in the window, also those that would
  open a new tab (`target=_blank`, `window.open`).
- **Other sites** open in a sheet inside the app, over the dashboard, with
  a large ✕ and the site's name; no bridge there. A wall screen can switch
  on **strict links**: other sites are not opened at all, except the ones
  Tiedenwerk itself needs (Google sign-in for calendars, the server's own
  OAuth consent pages).
- **No file chooser on a wall screen.** `<input type=file>` would open the
  system's file window, and from there the desktop. WebKitGTK refuses it
  natively in every frame (`run-file-chooser`). WebView2 has no such hook, so
  a script in every frame refuses it on both: the top frame and the
  server's own frames follow the live mode, a frame from another site the
  mode the dashboard opened in (a wall screen starts as one).
- **Downloads, `mailto:`, `tel:`:** ignored on a wall screen; handed to the
  system in a window.
- **Never** a browser window, a new app window, a file picker opening the
  desktop's folders on a wall screen (uploads there go through the camera or
  are refused with a message).

## 7. The wall screen's chain

### 7.1 Presence radar

The LD2410 radar the guide uses today (USB serial). The app finds it when
it's plugged in (by its USB-serial adapter and the radar's frame header),
reads it, and:

- gives the page `presence` events: the idle screen and the screensaver
  use them as they use the sensor today;
- reports them to the server as the script did (`/api/presence`), for the
  other screens and automations, authenticated by the device's own session
  instead of a copied UUID and token (a small server change, §8.2);
- switches the display on when someone comes and off after the device's
  delay, as the script did.

The Settings toggle "Presence sensor" on the device stays the switch; no
radar plugged in, nothing happens.

### 7.2 Display on, off, and the night

The rules live on the server, per device, in Settings → Devices, so
nobody has to go to the wall PC to change them; the webapp hands them to
the app (`displayPolicy`):

- **At night** (the family's bedtime, RFC-021, the same clock as the
  children's, or own times): display off, the dim night clock, or normal.
  Default: the night clock when the family has night switched on, otherwise
  off (§2.12).
- **During the day:** with a radar, off 30 s after nobody is there (today's
  behaviour, the default; the delay adjustable); without one, always on.
- **Waking:** by day presence or a touch; at night a touch only, so a
  hallway screen doesn't light up at 3 am; and the morning.

The app does it natively: Windows by the monitor-power message and the
execution state, Linux through the compositor (Wayland output power) or
DPMS (X11), macOS through its power manager. Wake on touch needs the panel
to report a touch while off; where it doesn't, the trial says so and the
default becomes "dim to black" instead of "off".

### 7.3 Staying awake

During the day the app keeps the system and the display from sleeping
(Windows' execution state, Linux's idle inhibitor, macOS's assertion). At
night it lets the display go and keeps the system awake, so the morning
wake works. Nothing of this in a window.

Built 2026-11-30 (`awake.rs`), for now all day on a wall screen (the night
comes with §7.2's policy): Windows' execution state for the display and the
system, held by a thread of its own; Linux a logind inhibitor for idle and
sleep, which logind grants only to the session on the active seat (a Cage
kiosk; the app traces a refusal); macOS `caffeinate`. Released in a window,
when the dashboard closes and with the app.

### 7.4 Starting

"Start with the computer" (on by default for a wall screen): the user's
autostart, no scheduled task. One instance only: a second start brings the
first to the front.

### 7.5 Crashing

A small watchdog restarts the app within a second if it dies, and the
webview if it hangs (no answer to a heartbeat for 30 s). Three crashes in
five minutes: it stops restarting and shows a plain message with "Restart"
instead of looping.

As built (2026-11-30): the process that starts is the supervisor, the app
its child; the child ends with it. A page that stops beating is reloaded;
a script that never yields ignores a reload, so thirty seconds later the
app ends itself and starts fresh, with a new renderer. On a wall screen an
event loop that stops answering for thirty seconds does the same (in a
window a native dialog may hold it, and someone is there). The app ends
itself without `abort`, which on Windows can show a crash report dialog.

### 7.6 The touch keyboard

Windows' touch keyboard has to appear when a field is tapped, as it does
in Edge on the reference box today. WebView2 supports that; the trial
confirms it on the Mele, with the registry settings the guide sets now
applied by the installer instead. On Linux there is no system keyboard
that does this reliably; whether the app brings its own is §12.1.

## 8. What changes in the webapp

### 8.1 Pages

- Detect the app (`__TIEDENWERK_DESKTOP__`), tell it the mode, the
  layout's design size for the zoom, and the display policy.
- Settings: "Exit app" and "Leave fullscreen" (app only, behind the PIN);
  per device "At night" and "During the day" (§7.2), shown for wall
  screens.
- Feed `presence` events into the idle logic the sensor already drives.

### 8.2 Server

- `/api/presence` accepts the device's own session for its own device
  (today: a bearer token), so the app needs nothing copied.
- The device row gets the display policy (one additive migration).

### 8.3 Old servers

An app on a server without these changes: the window and fullscreen work
(the mode follows the last choice in the app menu), links are handled by
the app; presence, night and the Settings entries are absent. The first
start says "update your server for wall-screen features" once.

## 9. Delivery

- **Builds:** Windows `.msi` and `.exe` (NSIS); Linux `.deb`, `.rpm`,
  AppImage; macOS universal `.dmg` (beta). Built in GitHub Actions from
  the app's repository (§12.4).
- **Unsigned at launch.** The install guide shows SmartScreen ("More info
  → Run anyway") and Gatekeeper (right-click → Open, or `xattr -cr` when
  macOS says "damaged") with screenshots, and why. SHA-256 sums with every
  release.
- **Updates:** the app checks GitHub Releases and verifies each update with
  the project's own update key (Tauri's updater; no Apple or Microsoft
  account). A wall screen installs at night, during its display-off time;
  a window asks. A failed update keeps the old version.
- **Logs:** a rolling log in the user's app-data folder; the app menu can
  copy the last 200 lines for a bug report (no secrets in it). As built
  (2026-11-30): `tiedenwerk.log` in the app's log folder, 1 MB and one
  older file; fields that could hold a secret (token, PIN, cookie,
  session, password, signature) are dropped and every address, also
  inside an error message, is cut to its origin (a path can carry a token
  or a join code). A crash is written by the next start.

## 10. Phases

0. **Trial, throwaway (about a week).** A bare Tauri window on Windows
   (WebView2) and Linux (WebKitGTK under Cage; a GNOME session for window mode), pointed
   at a test server with real layouts, festival scenes, creatures and a
   camera stream. Measured: viewport exactness, the zoom, rotation,
   rendering against the designer (§11), WebRTC/MSE camera playback, frame
   times on the N100, memory, the touch keyboard on Windows, display
   power and wake on touch on both. **Go or no-go for WebKitGTK** goes to
   the owner with the numbers; no-go means Electron for Linux (or both).
   Plan, measurements and report: [`025/`](025/) (branch
   `trial/desktop-engines`).
1. **The shell:** connect screen, the two modes and the live switch, links
   (§6.2), the reconnect screen, the app menu, autostart, single instance,
   updates, builds. Bridge review.
   In [`desktop/`](../../desktop/README.md): connect, both modes and the
   live switch, links with the sheet, the reconnect notice, the app menu,
   autostart, single instance; updates wired but off before the launch
   (§2a.5). Windows tested on the reference box (17 checks) and the bridge
   reviewed, 2026-11-30; two review points wait for the owner (trust over
   plain http, see the implementation log) and two belong to phase 2 (the
   PIN, no file chooser on a wall screen).
2. **The wall screen:** lockdown (§6.1), zoom and monitor choice, leaving
   (§5.4), the watchdog, the touch keyboard on Windows.
3. **The chain:** radar, display policy, staying awake, the server changes
   (§8.2) and the webapp's Settings.
4. **Release:** the install guide (both warnings), the wiki's kiosk pages
   rewritten around the app, a rehearsal on the reference Mele and on a
   Linux box from scratch, a household test on prod's wall screen.

## 11. How it's tested

- **Layout fidelity:** a rig renders each test layout in the app on each
  engine at the reference sizes and compares box positions (from the DOM)
  with the designer's, within 1 px; screenshots for a person's eye.
- **Bridge:** a page from another origin, a link sheet and an injected
  iframe must get no bridge; each command outside the list refused;
  `exitApp` without the PIN refused (red first).
- **Links:** every link kind of §6.2 on both platforms.
- **Chain:** a radar simulator on a virtual serial port; display policy
  against a fake clock; the watchdog by killing the process.
- **Upgrades:** the updater from version n−1 on both platforms, including
  a failed download.
- **Real hardware:** the Mele (Windows 11, touch panel, radar), an x86
  Linux box with Cage; the owner's household before the launch.

## 12. Open

1. **A keyboard of our own on Linux?** Without it, a Linux wall screen
   needs a hardware keyboard for the few text fields (join code, PIN,
   shopping items). An app-drawn keyboard would make Linux equal to
   Windows; it's a real piece of work. Proposal: after the launch, unless
   the trial shows Linux is where families go.
2. **Finding the server on the network.** The server announces nothing
   today. Proposal: typing the address at launch; an mDNS announcement
   from the server later.
3. **Electron if WebKitGTK fails** (phase 0): for Linux only, or for both
   platforms to keep one engine? Proposal: decide with the numbers.
4. **Where the app's code lives.** Proposal: its own repository
   (`tiedenwerk-desktop`), created at the launch like the Unraid template
   repository.
   **Decided (owner, 2026-11-30):** in the main repository (`desktop/`), and
   the release pipeline attaches the app's packages to each version's
   release there; the app's version is the release's
   (`.github/workflows/desktop.yml`).
   macOS (as in §3: a window, beta, no wall screen) ships from the start:
   built on GitHub's macOS runner, universal, ad-hoc signed; every release
   starts it there, and every build check also updates it 1.0.0 → 1.0.1.
5. **The name in the Start menu and the window title:** "Tiedenwerk", or
   the family's name from the server once connected? Proposal:
   "Tiedenwerk".

## 13. Not in this RFC

- **The dedicated wall-screen user** (Windows): a user that logs in by
  itself with the app as its shell, no desktop behind it; uninstall
  restores Explorer. The next release after this one.
- **Raspberry Pi / ARM** builds and a light mode for slow engines.
- **Signing** (Windows certificate, Apple Developer ID).
- **Mobile apps.** Phones and tablets keep the installed web app (PWA).
- **Several servers in one app**, kiosk management from afar (screens
  list, remote reload), screenshots of a wall screen in Settings.

## 14. System notifications (added 2026-12-01)

A family member using the app on a PC should get what a phone gets through
web push. The web views have no Push API (WebView2, WKWebView and WebKitGTK
offer no push service to an embedded page), so the app delivers them itself.

### 14.1 How a notification reaches the app

- **The pipeline decides, unchanged.** A device that switches notifications
  on in the app gets a row in `push_subscriptions` like a browser, with the
  endpoint `tiedenwerk-desktop:<device id>` and no keys (migration 101).
  Every sender already reads its recipients there, so the family, the person
  a push is for (reward requests to parents, decisions to the child's own
  device, no kiosks), the device's switch for each kind of push, quiet hours
  and birthday lead times apply to it exactly as to a browser, with no second
  copy of those rules. Where a browser row goes to a push service,
  `lib/push-sender.ts` writes a desktop row's notification to an outbox
  (`tiedenwerk.desktop_notifications`, not served by PostgREST).
- **The app fetches it** with the dashboard's session cookie, after the
  server proved its identity key, as it already does for the PIN and
  presence: `GET /api/desktop/notifications/inbox?wait=25`. The device and
  family come from the session; a revoked session or a removed device gets
  401. With nothing waiting the server holds the request up to 25 s and
  answers as soon as a row is queued (a `NOTIFY` on its own channel, so any
  server process answers), so a notification shows within a second or two
  without polling.
- **Once, to exactly that device.** `tiedenwerk.desktop_notifications_claim()`
  marks what it hands out delivered in the same statement and skips rows
  another claim holds (`FOR UPDATE SKIP LOCKED`); it hands out only rows of
  the session's family and device, only while that device's desktop row is
  on, and only younger than an hour (a push service's TTL here too: a PC
  that was off overnight is not greeted with yesterday's reminders).
- **Never twice on one computer.** One delivery per device: switching on in
  the app switches the device's browser rows off and the other way round, and
  `sendPushToMultiple` drops a browser row of a device that has a desktop row
  in the same batch.
- **Not the live connection.** The `/rest/v1` change feed is family-wide;
  putting notifications on it would show every device's notifications to the
  whole family's open pages, and it lives in the page, which a window in the
  background may throttle. The inbox is per device and native.
- **Additive.** A new table and function, a new route pair, and
  `push_key_check` skipping desktop rows (they have no VAPID key to change).
  No new scope, no new unauthenticated endpoint. The pipeline still needs
  push configured (VAPID keys), which every install path generates.

### 14.2 When the window is closed or minimised

Minimised, the app runs as before and notifications arrive. Closed, with
notifications on and the device not a wall screen:

- **Windows:** the window hides and the app stays in the notification area
  (a tray icon with *Open Tiedenwerk* and *Quit*, in the family's language).
  The first time, a notification says so.
- **macOS:** the window hides and the app stays in the Dock, as Mac apps do;
  a click on the Dock icon brings it back, Cmd+Q quits.
- **Linux:** the window hides and the app stays in the panel's tray, with
  the same menu, where the desktop has one: the app first loads
  libayatana-appindicator (or libappindicator) itself, under the names and in
  the order Tauri's loader uses (that loader panics when none loads), and asks
  the session bus whether `org.kde.StatusNotifierWatcher` has an owner (a
  panel that shows such icons; GNOME has one only with an AppIndicator
  extension). The library is checked once, the panel at every close (it may
  start after the app). Without either, closing quits as before, and Settings
  says the window has to stay open or minimised for notifications.
  `desktop/dev/test-tray.sh` runs the three cases headless.

With notifications off, closing quits everywhere, as before. A second start
brings the hidden window back. The watchdog (§7.5) does not watch a hidden
or minimised window: the engine slows its timers down, which would read as a
hang.

### 14.3 Wall screens

A wall screen shows everything live, so it gets no notifications unless
someone switches them on for it: the switch is per device and off until then
(Settings → Notifications says so on a wall screen). Closing to the
background never applies there.

### 14.4 Clicking one

The window comes back (shown, restored, focused) and opens the
notification's page in the dashboard: the app fires an event the page's
router answers (no reload), else it loads the path. Only a path on the
server is opened, never another site; both the server and the app check it.

A notification clicked after the app has quit starts it and opens its page
too. macOS hands the click to the starting app (the page travels in the
request's identifier). On Windows a toast of the installed app is a
`tiedenwerk://open/?t=<ticket>` link (protocol activation; the NSIS installer
registers the scheme under `HKCU\Software\Classes` for the installed
executable, and the uninstaller removes it): Windows starts the app with the
link, or a second start hands it to the running one. Any page or document
can hand Windows such a link, so it carries no page: the app keeps
`ticket → page` itself (in memory and `notification-links.json`, at most 50,
for 7 days), opens the page for a ticket (a single-use nonce) it knows once,
and ignores anything else. The stored page is checked again as above, and `/api`, `/oauth` and
`/auth` are never opened. Protocol activation is needed: Windows starts an
unpackaged app without a COM activator with no arguments at all, and a COM
activator (a CLSID on the shortcut and a class factory in the app) is more
surface than a scheme whose link opens nothing by itself. A build without
the installer's link (run from `target/`) keeps the in-process click, which
works only while the app runs.

### 14.5 Settings → Notifications in the app

The page finds `notifications` on the bridge and shows the same switch, the
same event choices, quiet hours and *Send test*, without web push's
requirements (https, an installed PWA, the browser's permission). The switch
is `PUT`/`DELETE /api/desktop/notifications` plus a word to the app, which
also answers where it keeps running when closed, for the page to say.

Switched on, the app also answers what the system said about showing them
(`permission`; only macOS asks, §14.6): `granted`, `denied`, `unsupported`
(macOS refuses this build outright), `pending` (the question is still on
screen) or `error`. On `denied` or `unsupported` the page switches the
device back off on the server and in the app rather than keep a switch on
that delivers nothing, and says why: for `denied`, *System Settings →
Notifications → Tiedenwerk*, then switch on again; for `unsupported`, that
this build can't show notifications on a Mac yet, with web push in Safari or
Chrome as the way to get them meanwhile. App builds before this answer
nothing, which the page reads as no question asked.

### 14.6 Per platform

- **Windows** (`tauri-winrt-notification`, what `tauri-plugin-notification`
  wraps): toasts under the AppUserModelID `de.tiedenwerk.desktop`, which
  Tauri's NSIS installer puts on the Start menu shortcut (and the MSI on its
  shortcut). A click while the app runs opens the page; a click in the Action
  Centre after the app ended starts it from the shortcut. A build run from
  `target/` borrows PowerShell's ID. Focus Assist may hold toasts back over a
  fullscreen app.
- **Linux** (`notify-rust` over D-Bus, the desktop's notification daemon; a
  Cage kiosk has none, and gets none): the click is the notification's
  default action.
- **macOS** (`objc2-user-notifications`, `UNUserNotificationCenter`):
  macOS shows nothing until the user allowed it, so the app asks
  (`requestAuthorization`, alert and sound) when someone switches
  notifications on in Settings, and at start for a device that already had
  them on; macOS shows its question only the first time and answers from the
  user's choice after that. A delegate shows notifications also while the
  window is in front (banner, list, sound) and handles the click; the page a
  click opens travels in the request's identifier, so a click still finds it
  after the app restarted, and is checked again (§14.4). Every answer, and
  every request macOS refuses, is a line in the app's log.
  1.50.0 used `mac-notification-sys`, which wraps the deprecated
  `NSUserNotificationCenter`: it never asks, current macOS drops what it posts
  for an app that isn't notarised, and the app never appeared under *System
  Settings → Notifications* (#634).
  **Ad-hoc signing.** Every release is ad-hoc signed (`codesign -s -`, no
  Apple certificate) with the fixed bundle identifier `de.tiedenwerk.desktop`
  (the release only sets the version). The framework needs nothing in
  `Info.plist` for banners (`NSUserNotificationAlertStyle` belonged to the old
  API) and no entitlement for local notifications. Whether macOS accepts an
  ad-hoc signed app here is not known until it runs on a Mac; if it doesn't,
  `requestAuthorization` fails with `UNErrorDomain` 1 ("Notifications are not
  allowed for this application"), the app reports `unsupported`, and
  Settings says so (§14.5) instead of pretending. Signing with a Developer ID
  would be the fix then. A binary run outside an app bundle (from `target/`)
  shows none: the framework throws there, so the app doesn't call it.
