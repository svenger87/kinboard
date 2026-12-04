import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { POST as servicesPost } from "../src/app/api/homeassistant/services/route";
import { GET as historyGet } from "../src/app/api/homeassistant/history/route";
import { GET as statisticsGet } from "../src/app/api/homeassistant/statistics/route";
import { GET as cameraGet } from "../src/app/api/homeassistant/camera/route";
import { STUB_FAMILY, routeDbAnswer, rows, stubCookie, installRouteDbStub } from "./helpers/route-db-stub";

/**
 * The Home Assistant routes put parts of the request into the path of a
 * request that carries the family's long-lived Home Assistant token. Only the
 * host is fixed (it comes from PIN-protected settings); whatever the caller
 * sends for the path must stay one segment of the endpoint the route is for.
 *
 * Each route runs in process against a stand-in database (one signed-in
 * screen, one Home Assistant configured) and a stand-in Home Assistant that
 * records every URL it is asked for. A refused request must be refused before
 * anything reaches Home Assistant, so every refusal also checks that the
 * upstream saw nothing.
 */

installRouteDbStub();

const HA = "http://ha.route-paths.invalid";
const realFetch = globalThis.fetch;
let upstream: string[] = [];

test.beforeEach(() => {
  upstream = [];
  rows.settings.push({
    family_id: STUB_FAMILY,
    key: "home_assistant",
    value: { url: HA, access_token: "long-lived-token" },
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const db = routeDbAnswer(input, init);
    if (db) return db;
    const href = String(input instanceof Request ? input.url : input);
    upstream.push(href);
    // An empty answer of the right shape: an object for statistics, a list for
    // the service call and the history; the camera proxy only needs a status.
    const body = new URL(href).pathname.endsWith("/api/history/statistics") ? "{}" : "[]";
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

test.afterEach(() => {
  globalThis.fetch = realFetch;
});

function serviceCall(body: Record<string, unknown>): Promise<Response> {
  return servicesPost(
    new NextRequest("http://localhost/api/homeassistant/services", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: stubCookie },
      body: JSON.stringify({ family_id: STUB_FAMILY, ...body }),
    }),
  );
}

const get = (path: string) => new NextRequest(`http://localhost${path}`, { headers: { cookie: stubCookie } });

test.describe("service calls", () => {
  test("a plain service call reaches /api/services/<domain>/<service>", async () => {
    const res = await serviceCall({ domain: "light", service: "turn_on", entity_id: "light.kitchen", service_data: { brightness: 80 } });
    expect(res.status).toBe(200);
    expect(upstream).toEqual([`${HA}/api/services/light/turn_on`]);
  });

  test("a list of entity ids is accepted", async () => {
    const res = await serviceCall({ domain: "media_player", service: "join", entity_id: ["media_player.a", "media_player.b_2"] });
    expect(res.status).toBe(200);
    expect(upstream).toEqual([`${HA}/api/services/media_player/join`]);
  });

  test("a service call without an entity id is accepted", async () => {
    const res = await serviceCall({ domain: "script", service: "good_night" });
    expect(res.status).toBe(200);
    expect(upstream).toEqual([`${HA}/api/services/script/good_night`]);
  });

  const refused: Array<[string, Record<string, unknown>]> = [
    ["a domain that walks up a level", { domain: "..", service: "states/lock.front_door" }],
    ["a service with a slash", { domain: "lock", service: "x/../../states/lock.front_door" }],
    ["a service that is '..'", { domain: "lock", service: ".." }],
    ["a percent-encoded slash", { domain: "lock", service: "unlock%2F..%2F..%2Ftemplate" }],
    ["an encoded dot segment", { domain: "%2e%2e", service: "template" }],
    ["a query string", { domain: "lock", service: "unlock?x=1" }],
    ["a fragment", { domain: "lock", service: "unlock#x" }],
    ["a backslash", { domain: "lock", service: "..\\template" }],
    ["upper case", { domain: "Lock", service: "unlock" }],
    ["whitespace", { domain: "lock ", service: "unlock" }],
    ["a non-string domain", { domain: ["lock"], service: "unlock" }],
    ["a non-string service", { domain: "lock", service: { a: 1 } }],
    ["an entity id with a slash", { domain: "lock", service: "unlock", entity_id: "lock.front/../x" }],
    ["an entity id without a domain", { domain: "lock", service: "unlock", entity_id: "front_door" }],
    ["a list holding a bad entity id", { domain: "lock", service: "unlock", entity_id: ["lock.a", "../b"] }],
    ["an entity id that is an object", { domain: "lock", service: "unlock", entity_id: { id: "lock.a" } }],
    ["an empty list of entity ids", { domain: "lock", service: "unlock", entity_id: [] }],
  ];
  for (const [what, body] of refused) {
    test(`refuses ${what} before calling Home Assistant`, async () => {
      const res = await serviceCall(body);
      expect(res.status).toBe(400);
      expect(upstream).toEqual([]);
    });
  }

  test("without a session nothing is checked or called", async () => {
    const res = await servicesPost(
      new NextRequest("http://localhost/api/homeassistant/services", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ family_id: STUB_FAMILY, domain: "light", service: "turn_on" }),
      }),
    );
    expect(res.status).toBe(401);
    expect(upstream).toEqual([]);
  });
});

test.describe("history and statistics", () => {
  const START = "2026-12-01T00:00:00.000Z";

  test("history with an ISO start time reaches /api/history/period/<start>", async () => {
    const res = await historyGet(get(`/api/homeassistant/history?family_id=${STUB_FAMILY}&entity_ids=sensor.a,sensor.b&start_time=${encodeURIComponent(START)}`));
    expect(res.status).toBe(200);
    expect(upstream).toHaveLength(1);
    expect(new URL(upstream[0]).pathname).toBe(`/api/history/period/${encodeURIComponent(START)}`);
  });

  test("statistics with an ISO start time are accepted", async () => {
    const res = await statisticsGet(get(`/api/homeassistant/statistics?family_id=${STUB_FAMILY}&statistic_ids=sensor.a&start_time=${encodeURIComponent(START)}`));
    expect(res.status).toBe(200);
    expect(upstream.length).toBeGreaterThan(0);
  });

  for (const bad of ["..", ".", "../config", "%2e%2e", "yesterday", ""]) {
    test(`history refuses start_time ${JSON.stringify(bad)}`, async () => {
      const res = await historyGet(get(`/api/homeassistant/history?family_id=${STUB_FAMILY}&entity_ids=sensor.a&start_time=${encodeURIComponent(bad)}`));
      expect(res.status).toBe(400);
      expect(upstream).toEqual([]);
    });
    test(`statistics refuse start_time ${JSON.stringify(bad)}`, async () => {
      const res = await statisticsGet(get(`/api/homeassistant/statistics?family_id=${STUB_FAMILY}&statistic_ids=sensor.a&start_time=${encodeURIComponent(bad)}`));
      expect(res.status).toBe(400);
      expect(upstream).toEqual([]);
    });
  }

  test("history refuses an end_time that is not a time", async () => {
    const res = await historyGet(get(`/api/homeassistant/history?family_id=${STUB_FAMILY}&entity_ids=sensor.a&start_time=${encodeURIComponent(START)}&end_time=x%26filter_entity_id%3Dlock.door`));
    expect(res.status).toBe(400);
    expect(upstream).toEqual([]);
  });
});

test.describe("camera", () => {
  test("the camera route still refuses a path in the entity id", async () => {
    const res = await cameraGet(get(`/api/homeassistant/camera?family_id=${STUB_FAMILY}&entity_id=${encodeURIComponent("../../states")}`));
    expect(res.status).toBe(400);
    expect(upstream).toEqual([]);
  });
});
