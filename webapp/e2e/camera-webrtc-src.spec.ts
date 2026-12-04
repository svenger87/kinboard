import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { POST as webrtcPost } from "../src/app/api/cameras/webrtc/route";
import { STUB_FAMILY, routeDbAnswer, rows, stubCookie, installRouteDbStub } from "./helpers/route-db-stub";

/**
 * /api/cameras/webrtc has two forms. `camera_id` looks the camera up in the
 * family's settings and hands go2rtc its URL. The older `src` form names a
 * stream from go2rtc.yaml — a WebRTC camera configured with
 * `/api/cameras/webrtc?src=<name>` as its URL, as the camera docs describe.
 *
 * go2rtc reads a URL in `src` as a source to connect to, so `src` must be a
 * plain stream name, and one a camera of this family actually uses; anything
 * else is refused before go2rtc hears of it. Runs in process against a
 * stand-in database and a stand-in go2rtc that records what it is asked.
 */

installRouteDbStub();

const GO2RTC = "http://go2rtc.webrtc-src.invalid";
const realFetch = globalThis.fetch;
let bridge: URL[] = [];
let goBefore: string | undefined;

test.beforeAll(() => {
  goBefore = process.env.GO2RTC_URL;
  process.env.GO2RTC_URL = GO2RTC;
});
test.afterAll(() => {
  if (goBefore === undefined) delete process.env.GO2RTC_URL;
  else process.env.GO2RTC_URL = goBefore;
});

test.beforeEach(() => {
  bridge = [];
  rows.settings.push({
    family_id: STUB_FAMILY,
    key: "cameras",
    value: {
      cameras: [
        { id: "cam-named", name: "Driveway", stream_type: "webrtc", stream_url: "/api/cameras/webrtc?src=hikvision", enabled: true, position: 0 },
        { id: "cam-off", name: "Old", stream_type: "webrtc", stream_url: "/api/cameras/webrtc?src=garage_old", enabled: false, position: 1 },
        { id: "cam-rtsp", name: "Door", stream_type: "rtsp", stream_url: "rtsp://10.0.0.5:554/door", auth: { username: "u", password: "p", type: "basic" }, enabled: true, position: 2 },
        { id: "cam-direct", name: "Direct", stream_type: "webrtc", stream_url: "http://10.0.0.9:1984/api/webrtc?src=direct_cam", enabled: true, position: 3 },
      ],
    },
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const db = routeDbAnswer(input, init);
    if (db) return db;
    bridge.push(new URL(String(input instanceof Request ? input.url : input)));
    return new Response(JSON.stringify({ type: "answer", sdp: "v=0" }), { status: 200 });
  }) as typeof fetch;
});

test.afterEach(() => {
  globalThis.fetch = realFetch;
});

const offer = (query: string, cookie: string | null = stubCookie) =>
  webrtcPost(
    new NextRequest(`http://localhost/api/cameras/webrtc?${query}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ type: "offer", sdp: "v=0" }),
    }),
  );

test("a stream name one of the family's cameras uses reaches go2rtc", async () => {
  const res = await offer("src=hikvision");
  expect(res.status).toBe(200);
  expect(bridge).toHaveLength(1);
  // A request without a trusted address counts as WAN, which swaps in the WAN variant.
  expect(["hikvision", "hikvision_wan"]).toContain(bridge[0].searchParams.get("src"));
});

test("camera_id still resolves the camera's own URL on the server", async () => {
  const res = await offer("camera_id=cam-rtsp");
  expect(res.status).toBe(200);
  expect(bridge).toHaveLength(1);
  expect(bridge[0].searchParams.get("src")).toBe("rtsp://u:p@10.0.0.5:554/door");
});

const refused: Array<[string, string]> = [
  ["an rtsp URL", "rtsp://10.0.0.1:554/stream"],
  ["an rtsp URL with credentials", "rtsp://admin:pw@192.168.1.20/Streaming/Channels/101"],
  ["an http URL", "http://169.254.169.254/latest/meta-data"],
  ["an ffmpeg source", "ffmpeg:http://10.0.0.1/x#video=h264"],
  ["an exec source", "exec:ls"],
  ["a name with a slash", "hikvision/../x"],
  ["a name with a colon", "hikvision:1"],
  ["a name with a space", "hikvision x"],
  ["a plain name no camera uses", "amcrest_hd"],
  ["the name of a disabled camera", "garage_old"],
  ["a name only a direct go2rtc URL uses", "direct_cam"],
];
for (const [what, src] of refused) {
  test(`refuses ${what} without asking go2rtc`, async () => {
    const res = await offer(`src=${encodeURIComponent(src)}`);
    expect(res.status).toBe(400);
    expect(bridge).toEqual([]);
  });
}

test("refuses everything without a session", async () => {
  const res = await offer("src=hikvision", null);
  expect(res.status).toBe(401);
  expect(bridge).toEqual([]);
});
