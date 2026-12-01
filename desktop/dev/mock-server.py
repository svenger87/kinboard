"""Disposable servers for the desktop shell test (dev/test-shell.sh).

:8766 plays the Tiedenwerk server. Its page polls /cmd for the next
instruction from the test and reports what it saw to /report, which is
logged. :8767 plays another site; it reports whether it was given the bridge.
"""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import base64
import json
import os
import sys
import threading
from pathlib import Path
from urllib.parse import urlparse

STATE = Path(os.environ.get("TIEDENWERK_MOCK_STATE", "/tmp/tiedenwerk-mock"))
STATE.mkdir(parents=True, exist_ok=True)
# TIEDENWERK_MOCK_HOST: the address to bind and to put in links; the Windows
# test (test-windows.ps1) runs the app on another machine and needs the LAN one.
HOST = os.environ.get("TIEDENWERK_MOCK_HOST", "127.0.0.1")
OUTSIDE = f"http://{HOST}:8767"

SERVER_PAGE = """<!doctype html><html><meta charset='utf-8'><title>Mock Tiedenwerk</title>
<body style='font:24px system-ui;background:#e9f4ef;padding:40px'>
<h1>Mock Tiedenwerk page</h1>
<p><a id='blank' href='OUTSIDE/' target='_blank'>Outside, new tab</a></p>
<p><a id='same' href='OUTSIDE/?same'>Outside, same tab</a></p>
<p><a id='own' href='/?own' target='_blank' onclick="report('own-clicked')">Own page, new tab</a></p>
<p><button id='opener' onclick="report('opener-clicked'); window.open('OUTSIDE/?opened')">window.open</button></p>
<p><input id='file' type='file' onpointerdown="report('picked:pick')">
<input id='text' value='type here'>
<button id='detached' onclick="const i = document.createElement('input'); i.type = 'file'; i.click(); report('picked:detached')">detached file input</button></p>
<script>
// keepalive: a report sent just before the page navigates away still arrives.
const report = (what) => fetch('/report?' + encodeURIComponent(what), { keepalive: true });
// What reaches the page itself (a wall screen stops these in wall.js).
window.addEventListener('contextmenu', () => report('contextmenu'));
window.addEventListener('wheel', (e) => { if (e.ctrlKey) report('ctrl-wheel:' + e.defaultPrevented); });
(async () => {
  try { await window.__TAURI__.core.invoke('saved_server'); report('setup-command:ALLOWED'); }
  catch { report('setup-command:denied'); }
  try { const h = await window.__TIEDENWERK_DESKTOP__.hello(); report('hello:' + h.version + ':' + h.capabilities.join(',')); }
  catch (e) { report('hello-failed:' + e); }
  report('disconnect-api:' + (typeof window.__TIEDENWERK_DESKTOP__?.disconnect));
  report('online:' + navigator.onLine);
  report('loaded:' + location.href);
})();
document.addEventListener('keydown', (e) => report('key:' + e.key + ':' + e.ctrlKey));
setInterval(async () => {
  const cmd = (await (await fetch('/cmd')).text()).trim();
  if (!cmd) return;
  report('cmd:' + cmd);
  if (cmd === 'click-blank') document.getElementById('blank').click();
  if (cmd === 'click-same') document.getElementById('same').click();
  if (cmd.startsWith('locate:')) {
    const id = cmd.slice(7);
    const r = document.getElementById(id).getBoundingClientRect();
    report('rect:' + id + ':' + Math.round(r.left + r.width / 2) + ',' + Math.round(r.top + r.height / 2));
  }
  if (cmd === 'leave') location.href = 'OUTSIDE/?left';
  if (cmd === 'mailto') location.href = 'mailto:someone@example.com';
  if (cmd === 'file') location.href = 'file:///etc/hostname';
  if (cmd === 'smb') location.href = 'smb://example.invalid/share';
  if (cmd === 'replace') location.href = 'data:text/html,<h1>not the dashboard</h1>';
  if (cmd === 'blank') location.href = 'about:blank';
  // A page stuck in a loop: no heartbeat (the watchdog).
  if (cmd === 'hang') { for (;;) {} }
  if (cmd === 'ping') report('pong:' + location.href);
  if (cmd === 'wall-state') {
    const style = (el) => getComputedStyle(el);
    const select = (el) => style(el).userSelect || style(el).webkitUserSelect;
    report('wall:' + select(document.body) + ':' + select(document.getElementById('text')) + ':' + style(document.body).cursor);
  }
  // File choosers open only from a person's click: the test clicks #file,
  // #detached (an input never in the document) and the frame's input.
  if (cmd === 'frame-file') {
    const f = document.createElement('iframe');
    f.id = 'file-frame'; f.src = 'OUTSIDE/frame-file'; f.width = 300; f.height = 80;
    f.onload = () => report('frame-file-loaded');
    document.body.appendChild(f);
  }
  if (cmd === 'iframe') {
    const f = document.createElement('iframe');
    f.src = 'OUTSIDE/frame'; f.width = 300; f.height = 120;
    document.body.appendChild(f);
  }
  // The wall-screen chain (RFC-025 §7): the device's display rules, the
  // layout's design size, Settings' exit and leave-fullscreen.
  const bridge = window.__TIEDENWERK_DESKTOP__;
  const answer = (name, promise) => promise.then((r) => report(name + '-ok:' + (r ?? ''))).catch((e) => report(name + '-error:' + e));
  if (cmd.startsWith('policy:')) answer('policy', bridge.displayPolicy(JSON.parse(cmd.slice(7))));
  if (cmd.startsWith('layout:')) {
    const [w, h] = cmd.slice(7).split('x').map(Number);
    answer('layout', bridge.matchLayout(h ? { width: w, height: h } : null));
  }
  if (cmd === 'exit') answer('exit', bridge.exitApp());
  if (cmd === 'leave-fs') answer('leave-fs', bridge.leaveFullscreen());
  if (cmd === 'kiosk' || cmd === 'window') {
    window.__TIEDENWERK_DESKTOP__.setMode(cmd)
      .then(() => report('mode-ok:' + cmd))
      .catch((e) => report('mode-error:' + e));
  }
}, 400);
</script></body></html>""".replace("OUTSIDE", OUTSIDE)

FRAME_FILE_PAGE = f"""<!doctype html><body style='margin:0'>
<input id='f' type='file' style='width:300px;height:80px' onpointerdown="fetch('http://{HOST}:8766/report?picked%3Aframe', {{ mode: 'no-cors' }})">"""

OUTSIDE_PAGE = """<!doctype html><html><meta charset='utf-8'><title>Outside site</title>
<body style='font:24px system-ui;padding:40px;background:#fff3d6'><h1>Outside site</h1>
<script>
const say = (what) => fetch('http://HOST:8766/report?' + encodeURIComponent(what), { mode: 'no-cors' });
say('outside-bridge:' + (window.__TIEDENWERK_DESKTOP__ ? 'EXPOSED' : 'none') + ':' + location.href);
if (window.__TAURI__) window.__TAURI__.core.invoke('saved_server')
  .then(() => say('outside-command:ALLOWED')).catch(() => say('outside-command:denied'));
</script></body></html>""".replace("HOST", HOST)


# The server's identity key (RFC-025 §4), as webapp/src/lib/server-identity.ts
# answers it. Kept in the state folder so /test/identity?rotate can play
# "another machine at this address" and ?off a server without a key.
IDENTITY_CONTEXT = "tiedenwerk-server-identity-v1:"


def identity_key():
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives import serialization
    path = STATE / "identity-key"
    if not path.exists():
        raw = Ed25519PrivateKey.generate().private_bytes(
            serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption())
        path.write_bytes(raw)
    return Ed25519PrivateKey.from_private_bytes(path.read_bytes())


def b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


# TIEDENWERK_MOCK_ADDRESSES: the addresses this server lists for itself
# (RFC-025 §3.5, comma-separated), signed as the webapp signs them. Unset: an
# answer without a list, as from a server before it.
ADDRESSES_CONTEXT = "tiedenwerk-server-addresses-v1:"
ADDRESSES = os.environ.get("TIEDENWERK_MOCK_ADDRESSES")


def identity_answer(challenge):
    from cryptography.hazmat.primitives import serialization
    key = identity_key()
    public = key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    signature = key.sign((IDENTITY_CONTEXT + challenge).encode())
    answer = {"version": 1, "key": b64url(public), "signature": b64url(signature)}
    if ADDRESSES is not None:
        listed = [a for a in ADDRESSES.split(",") if a]
        message = ADDRESSES_CONTEXT + challenge + "\n" + "\n".join(listed)
        answer["addresses"] = listed
        answer["addressesSignature"] = b64url(key.sign(message.encode()))
    return answer


def log(line):
    with open(STATE / "reports", "a") as f:
        f.write(line + "\n")


def handler(page):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def send(self, status, body, kind="text/html; charset=utf-8", headers=()):
            self.send_response(status)
            for name, value in headers:
                self.send_header(name, value)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            url = urlparse(self.path)
            if page == "outside":
                body = {
                    "/frame": "<p>an iframe from another site</p>",
                    "/frame-file": FRAME_FILE_PAGE,
                }.get(url.path, OUTSIDE_PAGE)
                return self.send(200, body.encode())
            if url.path == "/api/health":
                if (STATE / "down").exists():
                    return self.send(503, b"down")
                body = json.dumps({"status": "ok", "version": "1.18.0-rc.3", "db": True}).encode()
                return self.send(200, body, "application/json")
            if url.path == "/api/desktop/identity":
                from urllib.parse import parse_qs
                if (STATE / "identity-off").exists():
                    return self.send(404, b"")
                challenge = parse_qs(url.query).get("challenge", [""])[0]
                with open(STATE / "reports", "a") as out:
                    out.write("identity-asked\n")
                body = json.dumps(identity_answer(challenge)).encode()
                return self.send(200, body, "application/json")
            if url.path == "/api/desktop/pin":
                if (STATE / "down").exists():
                    return self.send(503, b"down")
                if not self.signed_in():
                    return self.send(401, b"")
                log("pin-state-asked")
                body = json.dumps({"set": (STATE / "pin").exists()}).encode()
                return self.send(200, body, "application/json")
            if url.path == "/test/pin":
                # ?1234 sets the family's PIN, ?none removes it.
                if url.query == "none":
                    (STATE / "pin").unlink(missing_ok=True)
                else:
                    (STATE / "pin").write_text(url.query)
                return self.send(204, b"")
            if url.path == "/test/identity":
                if url.query == "rotate":
                    (STATE / "identity-key").unlink(missing_ok=True)
                elif url.query == "off":
                    (STATE / "identity-off").touch()
                elif url.query == "on":
                    (STATE / "identity-off").unlink(missing_ok=True)
                return self.send(204, b"")
            if url.path == "/cmd":
                cmd_file = STATE / "cmd"
                cmd = cmd_file.read_text() if cmd_file.exists() else ""
                cmd_file.unlink(missing_ok=True)
                return self.send(200, cmd.encode(), "text/plain")
            if url.path == "/report":
                from urllib.parse import unquote
                with open(STATE / "reports", "a") as out:
                    out.write(unquote(url.query) + "\n")
                return self.send(204, b"")
            # The Windows test's driver runs on the app's machine and steers
            # through these instead of the state files.
            if url.path == "/test/cmd":
                from urllib.parse import unquote
                (STATE / "cmd").write_text(unquote(url.query))
                return self.send(204, b"")
            if url.path == "/test/cmd-pending":
                return self.send(200, b"1" if (STATE / "cmd").exists() else b"0", "text/plain")
            if url.path == "/test/reports":
                f = STATE / "reports"
                return self.send(200, f.read_bytes() if f.exists() else b"", "text/plain; charset=utf-8")
            if url.path == "/test/reset":
                for name in ("reports", "cmd", "down", "identity-key", "identity-off", "pin"):
                    (STATE / name).unlink(missing_ok=True)
                return self.send(204, b"")
            if url.path == "/test/down":
                if url.query == "on":
                    (STATE / "down").touch()
                else:
                    (STATE / "down").unlink(missing_ok=True)
                return self.send(204, b"")
            if url.path == "/":
                with open(STATE / "reports", "a") as out:
                    out.write("GET " + self.path + "\n")
                # The webapp's session cookie (HttpOnly): the app sends it
                # with its own PIN check (lock.rs).
                cookie = ("Set-Cookie", "tiedenwerk_session=mock-session; Path=/; HttpOnly; SameSite=Lax")
                return self.send(200, SERVER_PAGE.encode(), headers=[cookie])
            self.send(404, b"")

        def signed_in(self):
            cookie = self.headers.get("Cookie") or ""
            # The old name too, as the real server accepts it until 2.0.
            return "tiedenwerk_session=mock-session" in cookie or "kinboard_session=mock-session" in cookie

        def do_POST(self):
            url = urlparse(self.path)
            if page == "server" and url.path == "/api/presence":
                # The app reports the radar with the dashboard's session.
                if not self.signed_in():
                    return self.send(401, b"")
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(min(length, 4096)) or b"{}")
                log("presence:%s:%s" % (str(body.get("presence")).lower(), body.get("distance")))
                return self.send(200, b'{"success":true}', "application/json")
            if page != "server" or url.path != "/api/desktop/pin":
                return self.send(404, b"")
            if (STATE / "down").exists():
                return self.send(503, b"down")
            if not self.signed_in():
                return self.send(401, b"")
            length = int(self.headers.get("Content-Length") or 0)
            pin = json.loads(self.rfile.read(min(length, 4096)) or b"{}").get("pin")
            stored = STATE / "pin"
            result = "none" if not stored.exists() else "valid" if pin == stored.read_text() else "invalid"
            log("pin-asked:" + result)
            return self.send(200, json.dumps({"result": result}).encode(), "application/json")

    return Handler


servers = [ThreadingHTTPServer((HOST, 8766), handler("server")),
           ThreadingHTTPServer((HOST, 8767), handler("outside"))]
for server in servers[1:]:
    threading.Thread(target=server.serve_forever, daemon=True).start()
print("mock servers up", file=sys.stderr, flush=True)
servers[0].serve_forever()
