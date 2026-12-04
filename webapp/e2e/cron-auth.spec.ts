import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { randomInt } from "node:crypto";
import { requireCronAuth } from "../src/lib/cron-auth";
import { AUTH_FAILURE_LIMIT } from "../src/lib/auth-failure-limit";
import { PEER_HEADER, peerStamp } from "../src/lib/client-ip";
import { POST as purgeRecycleBin } from "../src/app/api/cron/purge-recycle-bin/route";
import { POST as simulateAttention } from "../src/app/api/attention/simulate/route";

/**
 * The scheduled-job routes (/api/cron/*) and /api/attention/simulate are
 * gated on one shared secret, sent as `Authorization: Bearer <CRON_SECRET>`.
 * lib/cron-auth.ts is the one place that checks it; e2e/api-route-auth.spec.ts
 * makes sure every such route goes through it.
 */

const SECRET = "s3cret-cron-value-for-tests";
const env = { CRON_SECRET: SECRET } as unknown as NodeJS.ProcessEnv;
const octet = () => randomInt(254) + 1;
const address = () => `10.${octet()}.${octet()}.${octet()}`;

function cronRequest(authorization: string | null, ip?: string, path = "/api/cron/purge-recycle-bin") {
  const headers: Record<string, string> = {};
  if (authorization !== null) headers.authorization = authorization;
  if (ip) headers[PEER_HEADER] = peerStamp(ip, false);
  return new NextRequest(`https://kb.example.com${path}`, { method: "POST", headers });
}

test.describe("requireCronAuth", () => {
  test("lets the right secret through", async () => {
    expect(await requireCronAuth(cronRequest(`Bearer ${SECRET}`, address()), env)).toBeNull();
  });

  test("refuses a wrong secret, a near miss and a bare secret with 401", async () => {
    for (const header of [`Bearer wrong`, `Bearer ${SECRET}x`, `Bearer ${SECRET.slice(0, -1)}`, SECRET, `bearer ${SECRET}`]) {
      const denied = await requireCronAuth(cronRequest(header, address()), env);
      expect(denied?.status, header).toBe(401);
      expect((await denied!.json()).code).toBe("not_authenticated");
    }
  });

  test("refuses a missing header with 401", async () => {
    const denied = await requireCronAuth(cronRequest(null, address()), env);
    expect(denied?.status).toBe(401);
  });

  test("fails closed without CRON_SECRET: 500 for every caller, even one sending `Bearer ` or `Bearer undefined`", async () => {
    for (const unset of [{}, { CRON_SECRET: "" }] as unknown as NodeJS.ProcessEnv[]) {
      for (const header of [null, "Bearer ", "Bearer undefined", `Bearer ${SECRET}`]) {
        const denied = await requireCronAuth(cronRequest(header, address()), unset);
        expect(denied?.status, String(header)).toBe(500);
        expect((await denied!.json()).error).toBe("Server misconfigured");
      }
    }
  });

  test("counts wrong secrets per address in the shared failed sign-in limit, and never refuses the right one", async () => {
    const guesser = address();
    for (let i = 0; i < AUTH_FAILURE_LIMIT; i++) {
      const denied = await requireCronAuth(cronRequest(`Bearer guess-${i}`, guesser), env);
      expect(denied?.status, `attempt ${i + 1}`).toBe(401);
    }
    const limited = await requireCronAuth(cronRequest("Bearer one-more", guesser), env);
    expect(limited?.status).toBe(429);
    expect(Number(limited!.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    // Same address, right secret: the job still runs.
    expect(await requireCronAuth(cronRequest(`Bearer ${SECRET}`, guesser), env)).toBeNull();
    // Another address is untouched.
    expect((await requireCronAuth(cronRequest("Bearer guess", address()), env))?.status).toBe(401);
  });

  test("a missing header and a caller without a known address are not counted", async () => {
    const quiet = address();
    for (let i = 0; i < AUTH_FAILURE_LIMIT + 5; i++) {
      expect((await requireCronAuth(cronRequest(null, quiet), env))?.status).toBe(401);
    }
    expect((await requireCronAuth(cronRequest("Bearer guess", quiet), env))?.status).toBe(401);

    for (let i = 0; i < AUTH_FAILURE_LIMIT + 5; i++) {
      expect((await requireCronAuth(cronRequest(`Bearer guess-${i}`), env))?.status).toBe(401);
    }
  });
});

test.describe("a real route, in-process", () => {
  const saved = process.env.CRON_SECRET;
  test.afterEach(() => {
    if (saved === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = saved;
  });

  test("a cron route refuses a wrong secret and a missing header, and fails closed without CRON_SECRET", async () => {
    const POST = purgeRecycleBin;
    process.env.CRON_SECRET = SECRET;
    expect((await POST(cronRequest("Bearer wrong", address()))).status).toBe(401);
    expect((await POST(cronRequest(null, address()))).status).toBe(401);

    delete process.env.CRON_SECRET;
    expect((await POST(cronRequest(`Bearer ${SECRET}`, address()))).status).toBe(500);
  });

  test("the right secret reaches the route's own work", async () => {
    // /api/attention/simulate checks its input before it touches the
    // database, so a bad `at` answers 400 from inside the route: past auth.
    const POST = simulateAttention;
    process.env.CRON_SECRET = SECRET;
    const request = new NextRequest("https://kb.example.com/api/attention/simulate", {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({ at: "not a time" }),
    });
    const response = await POST(request);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain("`at`");

    const wrong = await POST(new NextRequest("https://kb.example.com/api/attention/simulate", {
      method: "POST",
      headers: { authorization: "Bearer wrong", "content-type": "application/json" },
      body: JSON.stringify({ at: "not a time" }),
    }));
    expect(wrong.status).toBe(401);
  });
});
