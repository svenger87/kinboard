import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { redactForLog, redactUrlCredentials } from "../src/lib/redact-url";
import { encodeUserinfo, withRtspCredentials } from "../src/lib/go2rtc";
import { GET as camerasGet } from "../src/app/api/cameras/route";
import { POST as webrtcPost } from "../src/app/api/cameras/webrtc/route";
import { STUB_FAMILY, routeDbAnswer, rows, stubCookie, installRouteDbStub } from "./helpers/route-db-stub";

/**
 * Camera passwords stay out of the server log.
 *
 * An RTSP camera's address carries its password, the camera routes hand it to
 * go2rtc, and go2rtc quotes the source it failed on in its error text; a
 * failed fetch quotes the URL it was calling. Both were logged as they came.
 * The helper is tested with the forms such an address reaches a log line in,
 * then both routes are run in process against a go2rtc that fails with the
 * password in its answer, and every line they log is checked.
 */

const PW = "S3cr3t-pw";

test.describe("redactUrlCredentials", () => {
  const cases: Array<[string, string, string]> = [
    ["rtsp", `rtsp://admin:${PW}@10.0.0.5:554/Streaming/Channels/101`, "rtsp://***@10.0.0.5:554/Streaming/Channels/101"],
    ["rtsps", `rtsps://admin:${PW}@cam.local/s`, "rtsps://***@cam.local/s"],
    ["http", `http://admin:${PW}@10.0.0.9/snap.jpg`, "http://***@10.0.0.9/snap.jpg"],
    ["https upper-case scheme", `HTTPS://admin:${PW}@cam/x`, "HTTPS://***@cam/x"],
    ["user name only", "rtsp://admin@10.0.0.5/s", "rtsp://***@10.0.0.5/s"],
    ["an @ in the password", `rtsp://admin:p@ss${PW}@10.0.0.5/s`, "rtsp://***@10.0.0.5/s"],
    ["a colon in the password", `rtsp://admin:a:b:${PW}@10.0.0.5/s`, "rtsp://***@10.0.0.5/s"],
    ["ffmpeg source", `ffmpeg:rtsp://admin:${PW}@10.0.0.5/s#video=h264`, "ffmpeg:rtsp://***@10.0.0.5/s#video=h264"],
    ["quoted in go2rtc's error", `streams: wrong user/pass "rtsp://admin:${PW}@10.0.0.5/s"`, 'streams: wrong user/pass "rtsp://***@10.0.0.5/s"'],
    ["JSON-escaped slashes", `{"src":"rtsp:\\/\\/admin:${PW}@10.0.0.5\\/s"}`, '{"src":"rtsp:\\/\\/***@10.0.0.5\\/s"}'],
    ["percent-encoded in src=", `http://go2rtc:1984/api/frame.jpeg?src=rtsp%3A%2F%2Fadmin%3A${PW}%40192.168.1.5%3A554%2Fs&width=640`, "http://go2rtc:1984/api/frame.jpeg?src=rtsp%3A%2F%2F***%40192.168.1.5%3A554%2Fs&width=640"],
    ["lower-case percent-encoding", `src=rtsp%3a%2f%2fadmin%3a${PW}%40cam%2fs`, "src=rtsp%3a%2f%2f***%40cam%2fs"],
    ["an encoded @ inside the password", `src=rtsp%3A%2F%2Fadmin%3Ap%2540${PW}%40cam%2Fs`, "src=rtsp%3A%2F%2F***%40cam%2Fs"],
    ["percent-encoded twice", `src%3Drtsp%253A%252F%252Fadmin%253A${PW}%2540cam%252Fs`, "src%3Drtsp%253A%252F%252F***%2540cam%252Fs"],
    ["two URLs on one line", `a rtsp://u:${PW}@h1/x and http://v:${PW}@h2/y`, "a rtsp://***@h1/x and http://***@h2/y"],
  ];
  for (const [what, input, want] of cases) {
    test(what, () => {
      const out = redactUrlCredentials(input);
      expect(out).toBe(want);
      expect(out).not.toContain(PW);
    });
  }

  test("leaves text without credentials alone", () => {
    for (const s of ["rtsp://10.0.0.5:554/s", "dial tcp 10.0.0.5:554: i/o timeout", "mail admin@example.com", "src=hikvision", ""]) {
      expect(redactUrlCredentials(s)).toBe(s);
    }
  });

  test("an error is described with its cause, credentials removed from both", () => {
    const err = new TypeError(`Request cannot be constructed from a URL that includes credentials: http://admin:${PW}@10.0.0.9/snap.jpg`, {
      cause: new Error(`connect ECONNREFUSED for rtsp%3A%2F%2Fadmin%3A${PW}%40h`),
    });
    const out = redactForLog(err);
    expect(out).toContain("TypeError");
    expect(out).toContain("http://***@10.0.0.9/snap.jpg");
    expect(out).toContain("[cause]");
    expect(out).not.toContain(PW);
    expect(redactForLog({ detail: `rtsp://a:${PW}@h/` })).not.toContain(PW);
    const circular: Record<string, unknown> = { u: `rtsp://a:${PW}@h/` };
    circular.self = circular;
    expect(redactForLog(circular)).not.toContain(PW);
  });
});

/**
 * Credentials as a household may type them into the address field, with
 * characters that end a URL part: `/`, quotes, a backslash, `?`, `#`, `%`, a
 * space, `@`, `:`, non-ASCII. Each pair goes into every form an address
 * reaches a log line in and every place it sits in one; the output must be
 * exactly the same line with the userinfo as `***`, so no character of the
 * user name or password is left.
 */
const NASTY: Array<[string, string]> = [
  ["admin", "pa/ss"],
  ["admin", 'pa"ss'],
  ["admin", "pa'ss"],
  ["admin", "pa\\ss"],
  ["admin", "pa`ss"],
  ["admin", "p?a#s%41s"],
  ["admin", "two words"],
  ["us@er", "p@ss:w/rd"],
  ["ad:min", "a:b@c/d"],
  ["jürgen", "pässwört€"],
  ["admin", "pa://x@y"],
  ["admin", "pa<s>s;s,s=s"],
];

const FORMS: Record<string, (url: string) => string> = {
  raw: (u) => u,
  "JSON-escaped": (u) => JSON.stringify(u).slice(1, -1).replace(/\//g, "\\/"),
  "percent-encoded": (u) => encodeURIComponent(u),
  "percent-encoded twice": (u) => encodeURIComponent(encodeURIComponent(u)),
};

const PLACES: Record<string, (x: string) => string> = {
  "a bare URL": (x) => x,
  "a src= query value": (x) => `GET http://go2rtc:1984/api/frame.jpeg?src=${x}&width=640 failed`,
  "go2rtc's quoted error": (x) => `streams: wrong user/pass "${x}": 401 Unauthorized`,
};

const address = (userinfo: string, host: string) => `rtsp://${userinfo}@${host}:554/Streaming/Channels/101`;

test.describe("credentials with any character in them", () => {
  for (const [user, pass] of NASTY) {
    for (const [form, encode] of Object.entries(FORMS)) {
      for (const [place, put] of Object.entries(PLACES)) {
        test(`${JSON.stringify(user + ":" + pass)} ${form}, in ${place}`, () => {
          const line = put(encode(address(`${user}:${pass}`, "10.0.0.5")));
          expect(redactUrlCredentials(line)).toBe(put(encode(address("***", "10.0.0.5"))));
        });
      }
      test(`${JSON.stringify(user + ":" + pass)} ${form}, several on one line of an error`, () => {
        const mk = (ui: string) =>
          new Error(`fetch ${encode(address(ui, "cam1"))} failed; retry ${encode(address(ui, "cam2"))} via http://go2rtc:1984/api/streams`);
        // The stack frames differ only in where mk was called from.
        const text = (e: Error) => redactForLog(e).split("\n").filter((l) => !/^\s+at /.test(l)).join("\n");
        expect(text(mk(`${user}:${pass}`))).toBe(text(mk("***")));
      });
    }
  }

  test("an address whose sign-in cannot be told from its host is dropped to the next space", () => {
    expect(redactUrlCredentials("dial rtsp://admin:secret failed")).toBe("dial rtsp://*** failed");
    expect(redactUrlCredentials("dial rtsp://admin:se/cret")).toBe("dial rtsp://***");
    // A port is a port, and an IPv6 host is a host.
    for (const s of ["rtsp://cam:554/s", "rtsp://cam:/s", "http://[fe80::1]:8080/x", "http://[::1]/"]) {
      expect(redactUrlCredentials(s)).toBe(s);
    }
  });

  test("ordinary text with an @ is left alone, and what it knowingly takes too much of", () => {
    for (const s of [
      "mail sent to ops@example.com",
      "installed @scope/pkg@1.2.3 and left@right",
      "rtsp://cam.local/stream reachable",
      "two lines\nrtsp://cam/x ok\nmail ops@example.com",
    ]) {
      expect(redactUrlCredentials(s)).toBe(s);
    }
    // Accepted: an @ later on the same line as an address takes the text
    // between them with it.
    expect(redactUrlCredentials("rtsp://cam/x failed, mail ops@example.com")).toBe("rtsp://***@example.com");
  });
});

test.describe("credentials from the sign-in fields reach go2rtc encoded, and decode to what was typed", () => {
  // go2rtc parses the source with Go's net/url: userinfo may hold only these
  // characters, and %XX is decoded (a + stays a +).
  const GO_USERINFO = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:]|%[0-9A-Fa-f]{2})*$/;
  const goDecode = (s: string) => decodeURIComponent(s);

  for (const [user, pass] of [...NASTY, ["admin", "50%41"], ["admin", "a+b c"], ["admin", "\u{1F600}"]] as Array<[string, string]>) {
    test(JSON.stringify(user + ":" + pass), () => {
      const url = withRtspCredentials("rtsp://10.0.0.5:554/live", { username: user, password: pass });
      const userinfo = url.slice("rtsp://".length, url.lastIndexOf("@"));
      expect(userinfo).toMatch(GO_USERINFO);
      const [u, p] = userinfo.split(":");
      expect(goDecode(u)).toBe(user);
      expect(goDecode(p)).toBe(pass);
      expect(url.endsWith("@10.0.0.5:554/live")).toBe(true);
      // And the log line about it has neither.
      expect(redactUrlCredentials(`dial "${url}" failed`)).toBe('dial "rtsp://***@10.0.0.5:554/live" failed');
    });
  }

  test("plain credentials look as they did", () => {
    expect(withRtspCredentials("rtsp://10.0.0.5:554/live", { username: "admin", password: "hunter2" })).toBe("rtsp://admin:hunter2@10.0.0.5:554/live");
    expect(encodeUserinfo("a!b'c(d)e*f~g")).toBe("a%21b%27c%28d%29e%2Af~g");
  });
});

test.describe("the camera routes log no password", () => {
  installRouteDbStub();

  const realFetch = globalThis.fetch;
  const realError = console.error;
  const realLog = console.log;
  let logged: string[] = [];
  let bridge: "error-text" | "throws" = "error-text";
  let goBefore: string | undefined;

  test.beforeAll(() => {
    goBefore = process.env.GO2RTC_URL;
    process.env.GO2RTC_URL = "http://go2rtc.log-redaction.invalid";
  });
  test.afterAll(() => {
    if (goBefore === undefined) delete process.env.GO2RTC_URL;
    else process.env.GO2RTC_URL = goBefore;
  });

  test.beforeEach(() => {
    logged = [];
    rows.settings.push({
      family_id: STUB_FAMILY,
      key: "cameras",
      value: {
        cameras: [
          { id: "door", name: "Door", stream_type: "rtsp", stream_url: "rtsp://10.0.0.5:554/door", auth: { username: "admin", password: PW, type: "digest" }, enabled: true, position: 0 },
          { id: "snap", name: "Snap", stream_type: "mjpeg", stream_url: `http://admin:${PW}@10.0.0.9/video`, enabled: true, position: 1 },
        ],
      },
    });
    const capture = (...args: unknown[]) => {
      logged.push(args.map((a) => (typeof a === "string" ? a : (() => { try { return JSON.stringify(a) ?? String(a); } catch { return String(a); } })())).join(" "));
      for (const a of args) if (a instanceof Error) logged.push(`${a.stack}\n${String((a as { cause?: unknown }).cause)}`);
    };
    console.error = capture;
    console.log = capture;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const db = routeDbAnswer(input, init);
      if (db) return db;
      const href = String(input instanceof Request ? input.url : input);
      if (bridge === "throws") throw new TypeError(`fetch failed for ${href}`, { cause: new Error(`connect ECONNREFUSED ${href}`) });
      const src = new URL(href).searchParams.get("src") ?? "";
      return new Response(`streams: wrong user/pass "${src}"`, { status: 500 });
    }) as typeof fetch;
  });

  test.afterEach(() => {
    globalThis.fetch = realFetch;
    console.error = realError;
    console.log = realLog;
  });

  const snapshot = (id: string) =>
    camerasGet(new NextRequest(`http://localhost/api/cameras?family_id=${STUB_FAMILY}&camera_id=${id}&type=snapshot`, { headers: { cookie: stubCookie } }));
  const offer = () =>
    webrtcPost(
      new NextRequest("http://localhost/api/cameras/webrtc?camera_id=door", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: stubCookie },
        body: JSON.stringify({ type: "offer", sdp: "v=0" }),
      }),
    );

  for (const mode of ["error-text", "throws"] as const) {
    test(`a snapshot through go2rtc (${mode})`, async () => {
      bridge = mode;
      const res = await snapshot("door");
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(logged.length).toBeGreaterThan(0);
      expect(logged.join("\n")).not.toContain(PW);
    });

    test(`a WebRTC offer (${mode})`, async () => {
      bridge = mode;
      const res = await offer();
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(logged.length).toBeGreaterThan(0);
      expect(logged.join("\n")).not.toContain(PW);
    });
  }

  test("a camera URL with the password in it, fetched directly", async () => {
    bridge = "throws";
    const res = await snapshot("snap");
    expect(res.status).toBe(500);
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join("\n")).not.toContain(PW);
  });
});
