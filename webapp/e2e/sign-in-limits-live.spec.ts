import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { hasServiceKey } from "./helpers/service-key";
import { allowNewFamilies, lanPeer } from "./helpers/test-peer";
import { PEER_HEADER, peerStamp } from "../src/lib/client-ip";
import { createAdminClient } from "../src/lib/db/server";
import { SESSION_COOKIE } from "../src/lib/session";
import { clientBucket } from "../src/lib/rate-limit";
import { POST as createFamily } from "../src/app/api/session/create/route";
import { POST as joinFamily } from "../src/app/api/session/join/route";
import { POST as resume } from "../src/app/api/session/resume/route";
import { POST as recognize } from "../src/app/api/session/recognize/route";
import { POST as subscribe } from "../src/app/api/notifications/subscribe/route";
import { POST as unsubscribe } from "../src/app/api/notifications/unsubscribe/route";

/**
 * Signing in and push subscriptions, against a real database, in process.
 *
 *  - Resuming a device answers the same for an unknown device and a wrong
 *    hardware id, and counts per client like joining does.
 *  - The install-wide sign-in caps count failures only, and an IPv6 client
 *    counts per /64, so one client cannot lock every device out; many
 *    sources guessing together are still stopped.
 *  - A device subscribes and unsubscribes push for itself only.
 *
 * Needs a service-role key and POSTGREST_URL; skipped without. Families and
 * devices are `claude-sessions-scopes-*` and removed afterwards. Fills of
 * the install-wide join cap run with the clock set back (inThePast), so they
 * have expired for every other spec in this worker by the time the test ends.
 */

const HAS_STACK = hasServiceKey() && !!(process.env.POSTGREST_URL || process.env.SUPABASE_URL);
test.skip(!HAS_STACK, "needs a service-role key and POSTGREST_URL for a running stack");

const PREFIX = "claude-sessions-scopes-";
const STAMP = `${Date.now()}`;
let db: any;
let rateEnv: string | undefined;
let family: { id: string; joinCode: string; cookie: string; deviceId: string; hardwareId: string };

function req(path: string, body: unknown, peer: Record<string, string> = lanPeer("10.97"), cookie?: string): NextRequest {
  return new NextRequest(`http://localhost:3000${path}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...peer, ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}) },
  });
}

const fromAddress = (ip: string) => ({ [PEER_HEADER]: peerStamp(ip, false) });

/**
 * Run `fn` with Date.now `minutes` in the past: what it counts is gone once it
 * returns. Each test takes its own offset, smaller than the one before it:
 * a hit dated after the clock counts as live, so an earlier test's hits must
 * lie more than a window before the next test's clock.
 */
async function inThePast<T>(minutes: number, fn: () => Promise<T>): Promise<T> {
  const real = Date.now;
  const offset = minutes * 60_000;
  Date.now = () => real() - offset;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

allowNewFamilies();

test.beforeAll(async () => {
  db = createAdminClient();
  // The production caps, whatever this machine's environment raises them to.
  rateEnv = process.env.SESSION_RATE_LIMIT_PER_MINUTE;
  delete process.env.SESSION_RATE_LIMIT_PER_MINUTE;
  // A family of its own, made again if a failed test restarted the worker.
  const hardwareId = `${PREFIX}${STAMP}-${Math.random().toString(36).slice(2, 8)}`;
  const res = await createFamily(req("/api/session/create", { familyName: `${PREFIX}${STAMP}`, deviceName: "claude a", hardwareId }));
  const json = await res.json();
  if (res.status !== 200) throw new Error(`could not make a family: ${JSON.stringify(json)}`);
  family = { id: json.family.id, joinCode: json.family.join_code, cookie: res.cookies.get(SESSION_COOKIE)!.value, deviceId: json.device.id, hardwareId };
});

test.afterAll(async () => {
  if (rateEnv !== undefined) process.env.SESSION_RATE_LIMIT_PER_MINUTE = rateEnv;
  if (!db) return;
  const { data } = await db.from("families").select("id").like("name", `${PREFIX}%`);
  for (const f of data ?? []) await db.rpc("delete_family", { p_family_id: f.id });
  await db.from("devices").delete().like("hardware_id", `${PREFIX}%`);
});

test.describe("signing in", () => {

  test("resume: an unknown device and a wrong hardware id get the same answer", async () => {
    const unknown = await resume(req("/api/session/resume", { device_id: "00000000-0000-4000-8000-000000000000", hardware_id: "whatever" }));
    const wrong = await resume(req("/api/session/resume", { device_id: family.deviceId, hardware_id: "not-the-one" }));
    const notUuid = await resume(req("/api/session/resume", { device_id: "abc", hardware_id: "whatever" }));
    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(notUuid.status).toBe(401);
    const bodies = await Promise.all([unknown.json(), wrong.json(), notUuid.json()]);
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]).toEqual(bodies[0]);
    // And the right one still signs in.
    const ok = await resume(req("/api/session/resume", { device_id: family.deviceId, hardware_id: family.hardwareId }));
    expect(ok.status).toBe(200);
  });

  test("resume: ten tries a minute per client, and an IPv6 client is one client per /64", async () => {
    const peer = (n: number) => fromAddress(`2001:db8:77:${STAMP.slice(-4)}::${n.toString(16)}`);
    const statuses: number[] = [];
    for (let i = 1; i <= 11; i++) {
      statuses.push((await resume(req("/api/session/resume", { device_id: family.deviceId, hardware_id: "nope" }, peer(i)))).status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 401), statuses.join()).toBe(true);
    expect(statuses[10]).toBe(429);
    // The next /64 is another client.
    const other = await resume(req("/api/session/resume", { device_id: family.deviceId, hardware_id: family.hardwareId }, fromAddress(`2001:db8:78:${STAMP.slice(-4)}::1`)));
    expect(other.status).toBe(200);
  });

  test("join: one client hammering the endpoint does not lock everyone else out", async () => {
    // 120 wrong codes from one address: it is refused after its own ten,
    // and only those ten wrong codes count install-wide.
    const attacker = lanPeer("10.95");
    await inThePast(50, async () => {
      for (let i = 0; i < 120; i++) {
        await joinFamily(req("/api/session/join", { joinCode: "ZZZZZZ", hardwareId: `${PREFIX}${STAMP}-x${i}` }, attacker));
      }
      const res = await joinFamily(req("/api/session/join", { joinCode: family.joinCode, hardwareId: `${family.hardwareId}-b`, deviceName: "claude b" }));
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
    });
  });

  test("recognize: a screen that is recognised never spends the install-wide budget", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 150; i++) {
      // Fifteen screens on the home network, ten looks each.
      statuses.push((await recognize(req("/api/session/recognize", { hardware_id: family.hardwareId }, fromAddress(`10.94.${STAMP.slice(-2)}.${i % 15}`)))).status);
    }
    expect(statuses.filter((s) => s === 429)).toHaveLength(0);
  });

  test("many sources guessing together are still stopped, install-wide", async () => {
    await inThePast(40, async () => {
      // Ten sources, ten wrong codes each: the install-wide hundred.
      for (let s = 0; s < 10; s++) {
        const peer = fromAddress(`10.93.${s}.1`);
        for (let i = 0; i < 10; i++) {
          // 401, or already 429 if this worker counted wrong codes a moment ago.
          expect([401, 429]).toContain((await joinFamily(req("/api/session/join", { joinCode: "ZZZZZZ", hardwareId: `${PREFIX}${STAMP}-g${s}-${i}` }, peer))).status);
        }
      }
      // An eleventh source, even with the right code, waits.
      const late = await joinFamily(req("/api/session/join", { joinCode: family.joinCode, hardwareId: `${family.hardwareId}-c` }, fromAddress("10.93.200.1")));
      expect(late.status).toBe(429);
    });
    // The clock back where it was, that count has expired.
    const now = await joinFamily(req("/api/session/join", { joinCode: family.joinCode, hardwareId: `${family.hardwareId}-c`, deviceName: "claude c" }));
    expect(now.status).toBe(200);
  });
});

test.describe("a burst cannot get past the install-wide cap", () => {
  /** Count the family lookups by join code that reach the database while `fn` runs. */
  async function countingLookups<T>(fn: () => Promise<T>): Promise<{ result: T; lookups: number }> {
    const real = globalThis.fetch;
    let lookups = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (/\/families\?/.test(url) && url.includes("join_code=")) lookups++;
      return real(input, init);
    }) as typeof fetch;
    try {
      return { result: await fn(), lookups };
    } finally {
      globalThis.fetch = real;
    }
  }

  test("200 concurrent wrong codes from 200 sources: at most 100 lookups reach the database, the rest are refused", async () => {
    const { result, lookups } = await inThePast(30, () => countingLookups(() => Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        joinFamily(req("/api/session/join", { joinCode: "ZZZZZZ", hardwareId: `${family.hardwareId}-burst-${i}` }, fromAddress(`10.92.${i >> 8}.${i & 255}`)))
          .then((r) => r.status)),
    )));
    expect(lookups).toBeLessThanOrEqual(100);
    expect(result.filter((st) => st === 401).length).toBeLessThanOrEqual(100);
    expect(result.filter((st) => st === 429).length).toBeGreaterThanOrEqual(100);
  });

  test("50 concurrent wrong codes from one source: at most its own ten reach the database", async () => {
    const { lookups } = await inThePast(20, () => countingLookups(() => Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        joinFamily(req("/api/session/join", { joinCode: "ZZZZZZ", hardwareId: `${family.hardwareId}-one-${i}` }, fromAddress("10.91.0.1")))),
    )));
    expect(lookups).toBeLessThanOrEqual(10);
  });

  test("concurrent right codes give their slots back: the whole failure budget is still there afterwards", async () => {
    await inThePast(10, async () => {
      // A hundred devices joining at once, ten from each of ten addresses.
      const joins = await Promise.all(Array.from({ length: 100 }, (_, i) =>
        joinFamily(req("/api/session/join", { joinCode: family.joinCode, hardwareId: `${family.hardwareId}-ok-${i}`, deviceName: "claude ok" }, fromAddress(`10.90.${i % 10}.1`)))
          .then((r) => r.status)));
      expect(joins.filter((st) => st !== 200)).toEqual([]);
      // Those ten addresses can go on: their own slots came back too.
      const again = await joinFamily(req("/api/session/join", { joinCode: family.joinCode, hardwareId: `${family.hardwareId}-ok-again`, deviceName: "claude ok" }, fromAddress("10.90.0.1")));
      expect(again.status).toBe(200);
      // And all hundred wrong codes are still to be had, one after another.
      let refused = 0;
      for (let i = 0; i < 100; i++) {
        const st = (await joinFamily(req("/api/session/join", { joinCode: "ZZZZZZ", hardwareId: `${family.hardwareId}-after-${i}` }, fromAddress(`10.89.${i % 10}.1`)))).status;
        if (st === 429) refused++;
      }
      expect(refused).toBe(0);
      const over = await joinFamily(req("/api/session/join", { joinCode: "ZZZZZZ", hardwareId: `${family.hardwareId}-over` }, fromAddress("10.89.200.1")));
      expect(over.status).toBe(429);
    });
  });
});

test.describe("push subscriptions belong to the device that made them", () => {

  const sub = (n: string) => ({ endpoint: `https://push.example.invalid/${family.hardwareId}-${n}`, keys: { p256dh: "p", auth: "a" } });

  test("a device cannot subscribe or unsubscribe another device of its family", async () => {
    // Device b joins the family and subscribes itself.
    const joined = await joinFamily(req("/api/session/join", { joinCode: family.joinCode, hardwareId: `${family.hardwareId}-push-b`, deviceName: "claude push b" }));
    expect(joined.status).toBe(200);
    const b = { cookie: joined.cookies.get(SESSION_COOKIE)!.value, deviceId: (await joined.json()).device.id as string };
    const own = await subscribe(req("/api/notifications/subscribe", { subscription: sub("b"), deviceId: b.deviceId, familyId: family.id }, lanPeer(), b.cookie));
    expect(own.status).toBe(200);

    // Device a names b: refused, and b's subscription is untouched.
    const asOther = await subscribe(req("/api/notifications/subscribe", { subscription: sub("a"), deviceId: b.deviceId, familyId: family.id }, lanPeer(), family.cookie));
    expect(asOther.status).toBe(403);
    const removeOther = await unsubscribe(req("/api/notifications/unsubscribe", { deviceId: b.deviceId }, lanPeer(), family.cookie));
    expect(removeOther.status).toBe(403);
    const { data: bRows } = await db.from("push_subscriptions").select("device_id, is_active").eq("endpoint", sub("b").endpoint);
    expect(bRows).toEqual([{ device_id: b.deviceId, is_active: true }]);

    // Device a subscribing itself, without naming a device, gets its own row.
    const mine = await subscribe(req("/api/notifications/subscribe", { subscription: sub("a"), familyId: family.id }, lanPeer(), family.cookie));
    expect(mine.status).toBe(200);
    const { data: aRows } = await db.from("push_subscriptions").select("device_id").eq("endpoint", sub("a").endpoint);
    expect(aRows).toEqual([{ device_id: family.deviceId }]);

    // Unsubscribing by endpoint reaches only the caller's own rows.
    expect((await unsubscribe(req("/api/notifications/unsubscribe", { endpoint: sub("b").endpoint }, lanPeer(), family.cookie))).status).toBe(200);
    expect((await db.from("push_subscriptions").select("id").eq("endpoint", sub("b").endpoint)).data).toHaveLength(1);
    expect((await unsubscribe(req("/api/notifications/unsubscribe", { endpoint: sub("b").endpoint, deviceId: b.deviceId }, lanPeer(), b.cookie))).status).toBe(200);
    expect((await db.from("push_subscriptions").select("id").eq("endpoint", sub("b").endpoint)).data).toHaveLength(0);
  });
});

test("an IPv6 address counts under its /64; IPv4 and unknown stay as they are", () => {
  const r = (ip: string | null) => ({ headers: new Headers(ip ? fromAddress(ip) : {}) });
  expect(clientBucket(r("2001:db8:1:2:aaaa:bbbb:cccc:dddd"))).toBe("2001:db8:1:2::/64");
  expect(clientBucket(r("2001:db8:1:2::9"))).toBe("2001:db8:1:2::/64");
  expect(clientBucket(r("2001:0db8:0001:0002::1"))).toBe("2001:db8:1:2::/64");
  expect(clientBucket(r("2001:db8::1"))).toBe("2001:db8:0:0::/64");
  expect(clientBucket(r("::1"))).toBe("0:0:0:0::/64");
  expect(clientBucket(r("2001:db8:1:3::9"))).not.toBe(clientBucket(r("2001:db8:1:2::9")));
  expect(clientBucket(r("203.0.113.9"))).toBe("203.0.113.9");
  expect(clientBucket(r(null))).toBe("unknown");
});
