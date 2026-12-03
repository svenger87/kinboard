# Desktop app

The Tiedenwerk app shows your family's Tiedenwerk on a PC: in a normal
window on a laptop or desk PC, or filling the screen as a
[wall screen](Wall-Screen). It is a thin shell around your own server: it
holds no data of its own and keeps working with newer server versions.

| | Windows 11 (x64; 10 untested) | Linux (x86_64) | macOS 11 or newer (beta) |
|---|---|---|---|
| Window | ✔ | ✔ (GNOME, KDE, …) | ✔ |
| Wall screen | ✔ | ✔ under [Cage](https://github.com/cage-kiosk/cage) | – (use Windows or Linux) |
| Package | per-user installer (`.exe`) | `.deb`, `.AppImage` | `.dmg` (Apple silicon and Intel) |
| Updates itself | ✔ | AppImage ✔, `.deb` through a newer `.deb` | ✔ |

The Mac app is a beta: it's built and tested automatically on every
release, but not yet on many real Macs. Tell us in an issue how it went.

On Linux, live camera views over WebRTC don't play yet (the system's web
engine, WebKitGTK, is built without WebRTC on Ubuntu); the rest of the
dashboard is the same as on Windows.

The app doesn't run on a Raspberry Pi (it has no build for Linux on ARM), but a
Pi works as a wall screen in the browser: see
[Wall screen → Raspberry Pi](Wall-Screen#raspberry-pi-in-the-browser).

You need a Tiedenwerk server already running (see [Quick-start](Quick-start))
and the family's join code, which any signed-in device shows in **Settings**.

## Install on Windows

1. Download `Tiedenwerk_<version>_x64-setup.exe` and `SHA256SUMS-desktop`
   from the [latest release](https://github.com/svenger87/tiedenwerk/releases/latest).
2. The app isn't signed with a Microsoft certificate, so SmartScreen warns
   about it: **More info → Run anyway**. To be sure the file is the one we
   published, compare `Get-FileHash .\Tiedenwerk_*.exe` (PowerShell) with
   the sum on the release page.
3. It installs for the signed-in Windows user and doesn't ask for
   administrator rights.
4. At the end it asks **"Use this PC as a wall screen?"**. Say no on a normal
   PC. For a wall screen say yes: the touch keyboard then opens when you tap
   a field, and swiping in from the screen edges opens nothing. Windows asks
   once for permission for the second. (`/WALLSCREEN` answers yes for a
   scripted install.)

Uninstall from **Settings → Apps** as usual; that also puts those two
Windows settings back as they were before.

## Install on Linux

From the [latest release](https://github.com/svenger87/tiedenwerk/releases/latest):

- **Debian, Ubuntu and their relatives:** `sudo apt install ./Tiedenwerk_<version>_amd64.deb`
- **Anything else:** `chmod +x Tiedenwerk_*.AppImage`, then start it.

On a normal desktop the app is a window. A wall screen on Linux runs under
Cage; see [Wall screen → Linux](Wall-Screen#linux).

## Install on a Mac

1. Download `Tiedenwerk_<version>_universal.dmg` from the
   [latest release](https://github.com/svenger87/tiedenwerk/releases/latest)
   (one download for Apple silicon and Intel Macs), open it and drag
   **Tiedenwerk** into **Applications**.
2. The app isn't signed with an Apple developer certificate, so the first
   time you open it macOS says it can't check it for malicious software.
   Click **Done** (or **OK**), then open **System Settings → Privacy &
   Security**, scroll down to the message about Tiedenwerk and click
   **Open Anyway**, then confirm with your password. On macOS 14 and older,
   right-click the app in Applications and choose **Open** instead. Either
   way it's once; after that it opens normally. To check the download
   first: `shasum -a 256 Tiedenwerk_*.dmg` against `SHA256SUMS-desktop`.
3. The Mac app is a window only: for a screen on the wall, use a Windows or
   Linux PC (see [Wall screen](Wall-Screen)).

## Connecting

The first start shows **Connect**. Your server is usually listed under
**On this network**: tap it. Otherwise type the address you use in the
browser (for example `nas.local:3002` or `https://tiedenwerk.example.org`)
and press Connect. Then sign in with the family's join code, as on any new
device.

**Your server's identity.** On the first connection the app remembers the
server's identity key. If a different machine ever answers at that address
(a new device got the old IP, a DNS entry changed) the app doesn't show it:
it closes the dashboard and says so, and only someone at this PC can accept a
new key. If your router gives the server a new address, the app finds it
again by itself, but only a server that proves the same key. The key lives in
the server's database, so a restored or moved server (export/import) is still
the same server.

### Being found on the network

The server announces itself on the home network (mDNS,
`_tiedenwerk._tcp`). That works when the webapp container uses host
networking or has its own address on your network (macvlan). With Docker's
default bridge network the announcement doesn't leave the server; type the
address instead. Variables on the webapp container (or the all-in-one
image):

| Variable | Default | What it does |
|---|---|---|
| `TIEDENWERK_ANNOUNCE` | on | `0` turns the announcement off |
| `TIEDENWERK_ANNOUNCE_PORT` | the webapp's port | the port the home network reaches, when a port mapping differs |
| `TIEDENWERK_ANNOUNCE_URL` | – | the address the app should open instead, e.g. your https name behind a [reverse proxy](HTTPS) |
| `TIEDENWERK_ANNOUNCE_NAME` | `Tiedenwerk` | the name shown on Connect |

The server answers only devices on its own network segment.

### Away from home: Tailscale, a VPN, a second address

Over [Tailscale](HTTPS#unraid-7-use-tailscale) or another VPN the
announcement doesn't arrive (a VPN carries no multicast), so a PC that
reaches the server only that way can't find it by itself. Tell the server
which other addresses it has, and the app remembers them:

- **Settings → This install → Other addresses of this server**, one per line,
  for example `https://tiedenwerk.your-tailnet.ts.net` or
  `http://100.101.1.2:3001`. Only the family that runs the install sees this.
- or the variable `TIEDENWERK_SERVER_ADDRESSES` on the webapp container (or
  the all-in-one image), comma-separated. When it is set, it wins over
  Settings.

The server also lists `TIEDENWERK_ANNOUNCE_URL` and its site address
(`SITE_URL`) when they are set. Each connected app keeps the list (it is
signed with the server's identity key) and, when the address it uses stops
answering and nothing on the home network answers for it, tries those
addresses and continues at the one that proves the same key. An `https://`
address that proves it wins over `http://` ones; when two addresses of the same
kind prove it, the app follows neither by itself (one could be another machine
passing the questions on), and you type the address on Connect. It never
moves from an `https://` address to an `http://` one. A laptop that is
usually at home on the LAN address thus carries on over Tailscale when it's
away, without anyone typing anything.

Anyone who can reach your server can read this list, as they can its
identity key. If your server is reachable from the internet, that includes
the names you enter here.

## Using it in a window

It behaves like a browser window that shows only Tiedenwerk: links to other
sites open in a sheet over the dashboard with a large ✕ and an **Open in
browser** button. **Ctrl+,** opens the app menu: the server (and **Change
server**), **Start with the computer**, **Strict links** (other sites don't
open at all), **Match my layout**, **Next screen**, **Reload**,
**Fullscreen**, **Check for updates**, **Copy log** and **Quit**. F11
switches fullscreen too.

**Notifications** appear as the computer's own: switch them on in
**Settings → Notifications** inside the app (on a Mac, allow them when macOS
asks). With them on, closing the window
keeps the app running in the notification area (Windows) or the Dock (Mac);
see [Notifications → Desktop app](Notifications#desktop-app).

To turn this PC into a wall screen, switch on **kiosk mode** for it under
**Settings → Devices**; see [Wall screen](Wall-Screen).

## Updates

The app updates itself from our signed releases; it checks each update's
signature against a key built into the app, so a changed download is
refused. In a window it asks first. A wall screen doesn't ask: it installs
in its night time, once nobody has touched it for ten minutes (03:00–05:00
if it has no night times). A failed update keeps the version you have.

## When something goes wrong

- **"Can't reach your server"**: the dashboard stays as it was with a calm
  notice, and the app reconnects by itself when the server is back.
- **"This isn't the server you connected to"**: see *Your server's
  identity* above. If you really did replace the server (a fresh install, no
  backup restored), accept the new key at this PC. If you didn't, look
  for what else answers at that address before you do.
- **Not listed under "On this network"**: the container isn't on host
  networking or macvlan, or the PC is on another network segment (guest
  Wi-Fi, a separate VLAN). Type the address.
- **The app crashes or the page hangs**: it starts again by itself within a
  few seconds. After three crashes in five minutes it stops and shows a
  message with **Restart**.
- **A bug report**: app menu → **Copy log** copies the app's last 200 log
  lines, without passwords, PINs or full web addresses, ready to paste into
  an issue. The log itself: `%LOCALAPPDATA%\de.tiedenwerk.desktop\logs` on
  Windows, `~/.local/share/de.tiedenwerk.desktop/logs` on Linux,
  `~/Library/Logs/de.tiedenwerk.desktop` on a Mac.

## Related

- [Wall screen](Wall-Screen) — kiosk mode, display at night, the radar
- [Security and threat model → the desktop app](Security-and-Threat-Model#the-desktop-app)
- [People and devices](People-and-Devices)
