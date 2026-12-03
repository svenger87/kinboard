# Wall screen

A wall screen is a PC with a touchscreen that shows the family's dashboard
all day: in the kitchen, the hallway. With the [desktop app](Desktop-App)
it takes three steps: install the app, connect, switch on kiosk mode. The
app then does what a hand-built kiosk needed scripts and scheduled tasks
for:

- the dashboard fills the screen and nothing else can be opened;
- it starts with the computer, and starts again after a crash;
- the display goes dark when nobody is there and at night, with rules you
  set on the server;
- the presence radar is read by the app itself;
- updates install at night.

The hand-built setups ([Windows](Kiosk-Windows-11-Mele-4C),
[Linux](Kiosk-Linux-Guidance)) still work, but the app replaces them; don't
run both on one PC. A Raspberry Pi, which the app doesn't run on, is a wall
screen in the browser: see [Raspberry Pi](#raspberry-pi-in-the-browser).

## Making a PC a wall screen

1. Install the [desktop app](Desktop-App). On Windows, say yes to **"Use
   this PC as a wall screen?"**.
2. Connect and sign in with the family's join code.
3. In Tiedenwerk, open **Settings → Devices** and switch on **kiosk mode**
   for this PC.
4. The app asks once, on this PC, whether it should become a wall screen.
   Say yes. (A kiosk flag set from a phone can't take over a PC on its own.)

It now fills the screen and starts with the computer. Switch kiosk mode off
again and it is a normal window.

**Set a [Settings PIN](Security-and-Threat-Model#the-settings-pin).** On a
wall screen the app's menu, quitting, leaving fullscreen and changing the
server all ask for it. Without a PIN, anyone tapping can leave the app.

### Windows

Use a dedicated Windows account that signs in by itself (netplwiz, or
Sysinternals Autologon). While the app is a wall screen it swallows the
Windows key (and every Win+ shortcut except Win+L), Alt+Tab, Alt+Esc,
Alt+F4 and Ctrl+Esc, and the installer's wall-screen answer turns off the
edge swipes. **Ctrl+Alt+Del** always works, as Windows intends: that leads
to the Windows account, so give it a password the children don't know.

### Linux

On Linux a wall screen runs under **Cage**, a small Wayland compositor that
shows one app and nothing else; that is what keeps people out of the
desktop. In GNOME or KDE the app stays a window and says so. A PC used only
as a wall screen:

```sh
sudo apt install ./Tiedenwerk_<version>_amd64.deb cage wlopm
sudo useradd -m wall                       # a user just for the screen
sudo systemctl edit getty@tty1             # add, then save:
#   [Service]
#   ExecStart=
#   ExecStart=-/sbin/agetty --autologin wall --noclear %I $TERM
echo '[ "$(tty)" = /dev/tty1 ] && exec cage -- tiedenwerk-desktop' | sudo tee -a /home/wall/.profile
```

`wlopm` switches the display off and on. To rotate a portrait panel, Cage
needs version 0.2 or newer (Ubuntu 24.04 ships an older one that stops on
rotation). Linux has no on-screen keyboard that appears by itself under
Cage; use a keyboard for setting up.

### Raspberry Pi, in the browser

A Raspberry Pi is a supported wall screen, in a browser rather than the
app: the desktop app has no build for Linux on ARM. Open your Tiedenwerk
address in Chromium in kiosk mode (`chromium --kiosk <address>`), started
when the Pi signs in by itself; the [Linux kiosk guidance](Kiosk-Linux-Guidance)
has the autostart entries and launch flags for Chromium. It runs day to
day on a Pi at 1920×1200.

- Join with the family's code and switch on **kiosk mode** for the Pi under
  **Settings → Devices**, as for any wall screen.
- Under **Settings → Design** set **Animations** to *Reduced* or *Off* for
  that device if the display stutters, and **Text size** to read it from
  across the room. Both are stored per device, so the phones keep theirs.
- What the app does by itself (display off at night and when nobody is
  there, the radar, nightly updates) is up to the Pi here: the browser
  updates with the system, and the display and the radar are covered in
  [Linux kiosk guidance](Kiosk-Linux-Guidance#dpms--display-power) and
  [Presence sensor](Presence-Sensor).

## The display: night and day

Per device, under **Settings → Devices**, for a wall screen running the app:

**At night**
- **Night clock** — a dim clock and nothing else.
- **Display off** — dark; a tap wakes it for a minute (or the device's own
  delay).
- **As by day.**

…during the **family's bedtime** (the screensaver's night times) or the
device's **own times**.

**During the day**
- **Always on**, or
- **Off N s / min after nobody is there**: needs a presence sensor. Someone
  walking up switches it back on.

The defaults: the night clock when the screensaver's *Night* is on (else
display off), the family's bedtime, and by day 30 s without presence when
the device has a sensor (else always on). Presence never wakes a screen at
night, so a hallway screen doesn't light up for every trip to the
bathroom.

The rules live on the server: you change them from any device, and nobody
has to go to the wall PC. Only the server writes them, behind the Settings
PIN.

## The presence radar

An HLK-LD2410 radar on a USB-to-serial adapter (wiring:
[Presence sensor → Hardware](Presence-Sensor#hardware)). Plug it into the
wall-screen PC: the app finds it by itself, drives the day's display
timeout with it and reports presence to the server with its own sign-in.
Switch on the **presence sensor** for the device (the radar icon under
Settings → Devices) so the dashboard and automations see it. No script, no
token, no device ID to copy.

## Using it

- **The app menu:** five quick taps in the top-left corner, or **Ctrl+,**
  on a keyboard; it asks for the Settings PIN. Once the PIN was entered
  here, it keeps working while the server is away.
- **Leaving:** **Exit app** or **Leave fullscreen** under Settings →
  Devices (shown only in the app), or **Ctrl+Shift+Q**; all ask for the PIN.
- **Back to the wall screen** after leaving fullscreen: **Fullscreen** in
  the app menu, or **F11**. It also goes back on its own once nobody has
  used the PC for 30 minutes, and at the next start, so it still turns
  its display off at night.
- **Links to other sites** open in a sheet over the dashboard with a large
  ✕. **Strict links** in the app menu stops them opening at all.
- **No way out through the page:** no file chooser, no context menu, no
  page zoom, no text selection outside fields; the cursor hides when it
  doesn't move.
- **Several monitors:** the app menu's **Next screen** moves it; it
  remembers which.
- **Match my layout:** if the screen's size or Windows' display scaling
  differs from what the device's [layout](Layouts) was designed for, this
  zooms the page so the layout fits exactly.
- **The screen stays awake** while it should be on; Windows' and Linux's own
  sleep timers don't switch it off in between.

## Updates

A wall screen never asks. It checks every six hours and installs in its
night window (03:00–05:00 if it has none) once nobody has touched it for
ten minutes, then starts again on the dashboard.

## Moving from a hand-built kiosk

1. Note the device's name under Settings → Devices.
2. On the kiosk PC, remove what started Edge/Chromium and the presence
   script: the scheduled tasks (`KioskLauncher`, `PresenceSensor`,
   `DisplaySleep`, `DisplayWake`) on Windows, the autostart entry and
   `presence-sensor.service` on Linux. Leave the auto-signed-in user.
3. Install the app and follow *Making a PC a wall screen* above. The app
   joins as a new device: switch kiosk mode, the layout and the presence
   sensor on for it, then delete the old browser row.

## Related

- [Desktop app](Desktop-App) — install, connecting, updates, troubleshooting
- [Reference build](Reference-Build) — the hardware
- [Screensaver](Screensaver) — what shows while nobody uses the screen
- [Layouts](Layouts) — designing the wall screen's Home
