import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hitLimit, clientIp, sweepIdle } from "../src/lib/rate-limit";

/**
 * Pentest 2026-08-05, finding F1: POST /api/session/join was unmetered — 30
 * external attempts processed in 4.5s, none throttled, and each valid join
 * created a device + session row. Brute-force plus resource exhaustion.
 */

test.describe("the limiter", () => {
  test("allows up to the limit, then blocks", () => {
    const key = `t-${Math.random()}`;
    for (let i = 0; i < 5; i++) {
      expect(hitLimit(key, 5, 60_000).limited, `attempt ${i + 1}`).toBe(false);
    }
    expect(hitLimit(key, 5, 60_000).limited).toBe(true);
  });

  test("keys are independent — one attacker can't block another user", () => {
    const a = `a-${Math.random()}`;
    const b = `b-${Math.random()}`;
    for (let i = 0; i < 5; i++) hitLimit(a, 5, 60_000);
    expect(hitLimit(a, 5, 60_000).limited).toBe(true);
    expect(hitLimit(b, 5, 60_000).limited).toBe(false);
  });

  test("a blocked response carries a retry-after in the future", () => {
    const key = `r-${Math.random()}`;
    for (let i = 0; i < 3; i++) hitLimit(key, 3, 60_000);
    const r = hitLimit(key, 3, 60_000);
    expect(r.limited).toBe(true);
    expect(r.retryAfterMs).toBeGreaterThan(0);
    expect(r.retryAfterMs).toBeLessThanOrEqual(60_000);
  });

  test("counts only hits inside the window", async () => {
    const key = `w-${Math.random()}`;
    // Fill the limit, then wait out a short window and confirm it clears.
    for (let i = 0; i < 3; i++) hitLimit(key, 3, 40);
    expect(hitLimit(key, 3, 40).limited).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(hitLimit(key, 3, 40).limited).toBe(false);
  });
});

test.describe("client IP", () => {
  const req = (headers: Record<string, string>) =>
    ({ headers: { get: (k: string) => headers[k.toLowerCase()] ?? null } }) as never;

  test("takes the left-most x-forwarded-for entry", () => {
    expect(clientIp(req({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" }))).toBe("203.0.113.7");
  });

  test("X-Real-IP does not beat X-Forwarded-For: with the webapp published itself, a client can set it", () => {
    // Until 1.15, an install with Kong in front (KINBOARD_ENTRY=kong) trusted
    // X-Real-IP, which Kong overwrote. Kong is gone; an old KINBOARD_ENTRY
    // line in .env must not bring that trust back.
    const forged = { "x-forwarded-for": "1.2.3.4, 198.51.100.4", "x-real-ip": "198.51.100.4" };
    expect(clientIp(req(forged))).toBe("1.2.3.4");
    expect(readFileSync("src/lib/rate-limit.ts", "utf8")).not.toMatch(/process\.env\.KINBOARD_ENTRY|x-real-ip.*\n.*if \(real\)/);
  });

  test("falls back to x-real-ip, then a sentinel", () => {
    expect(clientIp(req({ "x-real-ip": "198.51.100.9" }))).toBe("198.51.100.9");
    expect(clientIp(req({}))).toBe("unknown");
  });
});

test("both endpoints wire the limiter in before doing any work", () => {
  const joinSrc = readFileSync(join(__dirname, "..", "src", "app", "api", "session", "join", "route.ts"), "utf8");
  const createSrc = readFileSync(join(__dirname, "..", "src", "app", "api", "session", "create", "route.ts"), "utf8");

  // Join caps on IP *and* hardware id, since x-forwarded-for is spoofable.
  expect(joinSrc).toContain('hitAnonymousLimit(`join:ip:');
  expect(joinSrc).toContain('hitAnonymousLimit(`join:hw:');
  // Both must reject before touching the database.
  for (const [name, src] of [["join", joinSrc], ["create", createSrc]] as const) {
    const guard = src.indexOf("status: 429");
    const db = src.indexOf("createAdminClient()");
    expect(guard, name).toBeGreaterThan(-1);
    expect(guard, `${name}: 429 before db`).toBeLessThan(db);
  }
});

test("a trusted store that is somehow full refuses newcomers rather than reset a bucket still counting", async () => {
  // Trusted keys (token ids, families, fixed names) cannot be minted by a
  // stranger, so this store filling up means something is wrong; it must
  // still never evict a live bucket and hand it a fresh count. Anonymous keys
  // have their own store (e2e/rate-limit-stores.spec.ts).
  const token = `token-${Math.random()}`;
  for (let i = 0; i < 3; i++) hitLimit(token, 3, 60_000);
  expect(hitLimit(token, 3, 60_000).limited).toBe(true);

  let refused = 0;
  for (let i = 0; i < 5_000; i++) if (hitLimit(`flood:${i}-${Math.random()}`, 10, 50).limited) refused++;
  expect(refused, "newcomers refused once the map is full").toBeGreaterThan(0);
  expect(hitLimit(token, 3, 60_000).limited, "the token's bucket survived the flood").toBe(true);

  // Leave the map as other specs in this worker expect it.
  await new Promise((r) => setTimeout(r, 60));
  sweepIdle(50);
  expect(hitLimit(`after-${Math.random()}`, 1, 60_000).limited).toBe(false);
});
