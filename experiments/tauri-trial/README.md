# RFC-025 phase 0: Tauri rendering trial

This is a disposable remote-page window, not the desktop app. It adds no
native bridge, device credentials or family data store. It tests RFC-025 §10's
first question: can the installed server page render faithfully in WebView2
and WebKitGTK?

The first Linux virtual-display smoke test is recorded in
[results-2026-11-30.md](results-2026-11-30.md).

## Run

Install the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/)
for the target OS. From this directory:

```sh
cd src-tauri
cargo run -- https://your-test-server.example
cargo run -- https://your-test-server.example --fullscreen
```

Use a test server. For a LAN HTTP address, browser APIs that require a secure
context (such as the camera) may fail independently of Tauri. Use HTTPS for
the media part of the trial.

For a first window smoke test without a Tiedenwerk server, serve `fixture/`
with `python3 -m http.server 8765 -d fixture` and point the trial at
`http://127.0.0.1:8765`. The fixture only verifies remote loading and viewport
reporting; it cannot establish layout fidelity.
The `--fullscreen` flag is for the wall-screen viewport check. On an ordinary
window, the title bar reduces the CSS viewport height, as expected.

## Record one row per device and layout

| Field | Value |
|---|---|
| OS, version, display, graphics driver | |
| Webview engine/version | |
| Panel pixels, system scale, rotation | |
| Window or Cage fullscreen | |
| Layout name and design size | |
| `measure-layout.js` output: browser and Tauri | |
| Screenshot: browser and Tauri | |
| Camera: WebRTC, MSE | |
| Festival and creature frame time, memory | |
| Touch keyboard, display off/on, wake by touch | |
| Problems and reproduction steps | |

Open the same designed Home or idle layout in a browser and the Tauri window.
Paste `measure-layout.js` into both devtools consoles. Compare matching widget
IDs and rects; RFC-025 §11 sets a 1 CSS px position target. Also inspect text
wrap, clipping, pictures and animation by eye. Save screenshots at the same
physical output size. Repeat in landscape and portrait, at native and 125% or
150% scale, with a camera and an animated festival scene.

Run Windows on the reference Mele and Linux under Cage, plus a Linux window
session. Exercise the touch keyboard and actual display power separately;
this trial does not yet control either. Record their baseline behaviour before
building the native chain.

No result from this runner alone is a go decision. The owner decides whether
WebKitGTK is faithful enough, using the recorded measurements.
