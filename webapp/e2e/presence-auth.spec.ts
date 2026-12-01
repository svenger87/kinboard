import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { GET, POST, DELETE } from "../src/app/api/presence/route";
import { hashToken } from "../src/lib/session";

test("presence state requires a family session to read or clear", async () => {
  const url = "http://localhost/api/presence?device_id=test-device";
  expect((await GET(new NextRequest(url))).status).toBe(401);
  expect((await DELETE(new NextRequest(url, { method: "DELETE" }))).status).toBe(401);
});

test("only the configured sensor credential can publish presence", async () => {
  const prior = process.env.PRESENCE_SENSOR_TOKEN;
  process.env.PRESENCE_SENSOR_TOKEN = "test-sensor-secret";
  try {
    const request = (token?: string) => new NextRequest("http://localhost/api/presence", {
      method: "POST",
      headers: token ? { authorization: `Bearer ${token}` } : {},
      body: JSON.stringify({ device_id: "test-device", presence: true }),
    });
    expect((await POST(request())).status).toBe(401);
    expect((await POST(request("wrong-secret"))).status).toBe(401);
    expect((await POST(request("test-sensor-secret"))).status).toBe(200);
  } finally {
    if (prior === undefined) delete process.env.PRESENCE_SENSOR_TOKEN;
    else process.env.PRESENCE_SENSOR_TOKEN = prior;
  }
});

// RFC-025 §8.2: the desktop app reports with the dashboard's session cookie
// and no Authorization header (lib/presence-auth.ts decides the device; its
// cases are in e2e/desktop-chain.spec.ts). Here the route's two doors, against
// a stand-in PostgREST that knows one session: GOOD, of device OWN.
const OWN = "c1a0de00-0025-4000-8000-00000000d001";
const OTHER = "c1a0de00-0025-4000-8000-00000000d002";
const FAMILY = "c1a0de00-0025-4000-8000-00000000f001";

test("the device's own session reports for its own device only; a bearer request is untouched", async () => {
  const prior = process.env.PRESENCE_SENSOR_TOKEN;
  const priorRest = process.env.POSTGREST_URL;
  const priorKey = process.env.TIEDENWERK_SERVICE_ROLE_KEY;
  process.env.PRESENCE_SENSOR_TOKEN = "test-sensor-secret";
  const good = hashToken("GOOD");
  const rest = createServer((req, res) => {
    const known = req.method === "GET" && req.url?.includes("device_sessions") && req.url.includes(good);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(known
      ? JSON.stringify([{ id: "s1", family_id: FAMILY, device_id: OWN, expires_at: "2999-01-01T00:00:00Z",
          revoked_at: null, last_used_at: new Date().toISOString(), settings_unlocked_until: null }])
      : "[]");
  });
  await new Promise<void>((done) => rest.listen(0, "127.0.0.1", done));
  process.env.POSTGREST_URL = `http://127.0.0.1:${(rest.address() as AddressInfo).port}`;
  process.env.TIEDENWERK_SERVICE_ROLE_KEY ??= "test-not-a-key";
  try {
    const request = (headers: Record<string, string>, body: unknown) => new NextRequest("http://localhost/api/presence", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const own = { cookie: "tiedenwerk_session=GOOD" };
    // Its own device, named or left out (the app does not know its id).
    expect((await POST(request(own, { presence: true, distance: 120 }))).status).toBe(200);
    // A desktop app signed in before the rename sends the old cookie name (until 2.0).
    expect((await POST(request({ cookie: "kinboard_session=GOOD" }, { presence: true }))).status).toBe(200);
    expect((await POST(request(own, { device_id: OWN, presence: false }))).status).toBe(200);
    // Another device of the family: refused like a bad token.
    expect((await POST(request(own, { device_id: OTHER, presence: true }))).status).toBe(401);
    expect((await POST(request(own, { presence: "yes" }))).status).toBe(400);
    // A session nobody issued.
    expect((await POST(request({ cookie: "tiedenwerk_session=not-a-session" }, { presence: true }))).status).toBe(401);
    // A bearer request is the sensor's, whatever cookies it carries: unchanged.
    const both = { ...own, authorization: "Bearer test-sensor-secret" };
    expect((await POST(request(both, { device_id: OTHER, presence: true }))).status).toBe(200);
    expect((await POST(request({ ...both, authorization: "Bearer wrong-secret" }, { device_id: OWN, presence: true }))).status).toBe(401);
    // And the token path still needs device_id.
    expect((await POST(request({ authorization: "Bearer test-sensor-secret" }, { presence: true }))).status).toBe(400);
  } finally {
    if (prior === undefined) delete process.env.PRESENCE_SENSOR_TOKEN;
    else process.env.PRESENCE_SENSOR_TOKEN = prior;
    if (priorRest === undefined) delete process.env.POSTGREST_URL;
    else process.env.POSTGREST_URL = priorRest;
    if (priorKey === undefined) delete process.env.TIEDENWERK_SERVICE_ROLE_KEY;
    rest.close();
  }
});
