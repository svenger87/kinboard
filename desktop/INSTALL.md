# Installing the Tiedenwerk app

The app shows your family's Tiedenwerk in a window on a PC, or turns a PC
into a wall screen: the dashboard fills the screen, nothing else can be
opened, and the screen goes dark when nobody is there or at night.

You need a Tiedenwerk server already running at home, and the family's join
code to sign this PC in (in Settings, on a device that's already signed in).

## Windows

1. Download `Tiedenwerk_<version>_x64-setup.exe` and `SHA256SUMS-desktop` from
   the [latest release](https://github.com/svenger87/tiedenwerk/releases/latest). The app is not signed with a Microsoft certificate, so
   Windows SmartScreen warns about it: click **More info → Run anyway**. If
   you want to be sure the file is the one we published, compare its sum
   (`Get-FileHash .\Tiedenwerk_*.exe` in PowerShell) with the one on the
   release page.
2. The installer installs for the signed-in Windows user; it doesn't ask
   for administrator rights.
3. At the end it asks **"Use this PC as a wall screen?"**. Say yes for a
   wall screen: the touch keyboard then appears when you tap a field, and
   swiping in from the screen edges opens nothing. Windows asks once for
   permission for the second one. Say no on a normal PC.
   (For scripted installs, `/WALLSCREEN` answers yes without asking.)

Uninstall from Settings → Apps, as usual. That also puts the two wall-screen
settings back as they were before.

## Linux

- **Debian, Ubuntu and their relatives (64-bit PCs):** download the `.deb` and
  install it with `sudo apt install ./Tiedenwerk_<version>_amd64.deb`.
- **Anything else:** download the `.AppImage`, make it executable
  (`chmod +x Tiedenwerk_*.AppImage`) and start it. AppImages update
  themselves; a `.deb` is updated through a newer `.deb`.

In a normal desktop (GNOME, KDE, …) the app is a window. A **wall screen on
Linux runs under [Cage](https://github.com/cage-kiosk/cage)**, a tiny
compositor that shows one app and nothing else; that is what keeps people
out of the desktop. A minimal setup on a PC used only as a wall screen:

```sh
sudo apt install cage wlopm                      # wlopm switches the display
sudo useradd -m wall                             # a user just for the screen
# Sign that user in automatically on the first console:
sudo systemctl edit getty@tty1   # add, then save:
#   [Service]
#   ExecStart=
#   ExecStart=-/sbin/agetty --autologin wall --noclear %I $TERM
# Start the app in Cage when it signs in:
echo '[ "$(tty)" = /dev/tty1 ] && exec cage -- tiedenwerk-desktop' | sudo tee -a /home/wall/.profile
```

A portrait panel needs Cage 0.2 or newer to rotate (Ubuntu 24.04 ships an
older one). Under Cage, Linux has no on-screen keyboard that appears by itself; use a
keyboard for signing in.

## Connecting

The first start shows **Connect**. Your server is usually listed under
**On this network**: tap it. Otherwise type its address, the one you use in
the browser (for example `nas.local:3002`), and press Connect. Then sign in
with the family's join code as on any new device.

The first time, the app remembers your server's identity key. If another
machine ever answers at that address, the app closes the dashboard and says
so, instead of showing it; only someone at this PC can accept a new key.
If your router gives the server a new address, the app finds it again by
itself, but only a server that proves the same key.

*For the server:* it announces itself on the home network (mDNS). That
works when the container uses host networking or has its own address on
your network (macvlan). With Docker's default bridge network the
announcement doesn't leave the server, and you type the address instead.
`TIEDENWERK_ANNOUNCE=0` turns the announcement off;
`TIEDENWERK_ANNOUNCE_URL` names the address to open instead (for example
your https address behind a reverse proxy).

## Making it a wall screen

On the dashboard, open **Settings → Devices** and switch on **kiosk mode**
for this PC. The app asks once, on this PC, whether it should become a wall
screen; say yes. It then fills the screen and starts with the computer.
(On Windows that is all; on Linux it has to run under Cage, see above.)

In the same place, for this device:

- **At night:** display off, a night clock, or as by day; with the
  family's bedtime or its own times. A tap wakes a dark screen for a
  moment.
- **During the day:** always on, or off a while after nobody is there,
  which needs a presence sensor.

**Presence sensor:** an LD2410 radar on a USB-to-serial adapter. Plug it
into the wall-screen PC; the app finds it by itself and reports to the
server. Switch on the presence sensor for the device (the radar icon in
Settings → Devices). No script, no token.

## Using a wall screen

- **The app menu:** five quick taps in the top-left corner, or Ctrl+, on a
  keyboard. On a wall screen it asks for the family's Settings PIN first.
  Once entered here, the PIN keeps working when the server is away.
- **Leaving:** **Exit app** under Settings → Devices, or Ctrl+Shift+Q;
  both ask for the PIN. On Windows, Ctrl+Alt+Del always works and leads to
  the Windows account, as it should.
- **Links to other sites** open in a sheet over the dashboard, with a large
  ✕ to close it. "Strict links" in the app menu turns that off.
- **Several screens:** the app menu's "Next screen" moves the wall screen
  to another monitor; it remembers which.
- **"Match my layout"** in the app menu zooms the dashboard to the layout
  designed for this device, when the screen's size differs.

## When something goes wrong

- **The server is away:** the dashboard stays as it was, with a notice that
  it reconnects; it does, by itself.
- **The app crashes or the page hangs:** it starts again by itself within a
  few seconds. After three crashes in five minutes it stops trying and shows
  a message with **Restart**.
- **A bug report:** open the app menu and tap **Copy log**: it copies the
  app's last 200 log lines, without passwords, PINs or full web addresses,
  ready to paste. The log itself is in
  `%LOCALAPPDATA%\de.tiedenwerk.desktop\logs` on Windows and
  `~/.local/share/de.tiedenwerk.desktop/logs` on Linux.

## Updates

The app updates itself from our signed releases (it checks the signature
with its own key). In a window it asks first. A wall screen doesn't ask: it
installs during its night time, once nobody has touched it for ten minutes
(between 03:00 and 05:00 if it has no night times). A failed update keeps
the version you have.
