import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { redactForLog, redactUrlCredentials } from "../src/lib/redact-url";
import { GET as camerasGet } from "../src/app/api/cameras/route";
import { POST as webrtcPost } from "../src/app/api/cameras/webrtc/route";
import { STUB_FAMILY, routeDbAnswer, rows, stubCookie, useRouteDbStub } from "./helpers/route-db-stub";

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

test.describe("the camera routes log no password", () => {
  useRouteDbStub();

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
