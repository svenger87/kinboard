import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FamilySessionUnavailableError,
  clearFamilyToken,
  familySessionState,
  getFamilyToken,
  onFamilySessionRevoked,
  primeFamilyToken,
} from "../src/lib/db/family-token";
import { checkWithoutToken, screenWasRemoved } from "../src/lib/stored-family-check";
import {
  JoinFailedError,
  joinFailureFromStatus,
  joinFailureMessageKey,
  readPinCheck,
} from "../src/lib/sign-in-failures";
import { codeOnly } from "./source-helpers";

/**
 * The browser's half of "what is this screen's session?" — see
 * session-states-live.spec.ts for the server's.
 *
 * The chain that signed a wall screen out over a database hiccup ran through
 * here: the token request failed, the cached token was dropped, every query
 * went out without one, row-level security answered the family lookup with
 * nothing, and the auth guard took "nothing" for "the family is gone". Each
 * link is held below: a failed token request keeps the token, a request with
 * no token at hand fails instead of going out anonymously, and the family
 * check never reads an anonymous empty answer as a verdict.
 */

const read = (...p: string[]) => codeOnly(readFileSync(join(__dirname, "..", ...p), "utf8"));
const realFetch = globalThis.fetch;

/** Answer /api/session/token with `answer` and count the requests. */
function serveToken(answer: () => Response) {
  const calls = { n: 0 };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.endsWith("/api/session/token")) throw new Error(`unexpected request to ${url}`);
    calls.n++;
    return answer();
  }) as typeof fetch;
  return calls;
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test.describe("the family token", () => {
  test.beforeEach(() => clearFamilyToken());
  test.afterEach(() => {
    globalThis.fetch = realFetch;
    clearFamilyToken();
  });

  test("a 503 from the token route keeps the token the screen has", async () => {
    // Close to expiry, so the next call asks the server for a new one.
    primeFamilyToken("still-mine", Math.floor(Date.now() / 1000) + 5);
    const calls = serveToken(() => json({ error: "session check failed" }, 503));
    expect(await getFamilyToken()).toBe("still-mine");
    expect(calls.n).toBe(1);
    expect(familySessionState()).toBe("unavailable");
  });

  test("with no token at hand, a 503 fails the request instead of sending it without one", async () => {
    serveToken(() => json({ error: "session check failed" }, 503));
    await expect(getFamilyToken()).rejects.toBeInstanceOf(FamilySessionUnavailableError);
  });

  test("a removed device hears 'revoked' and its listeners are told; no session is 'none'", async () => {
    let told = 0;
    const off = onFamilySessionRevoked(() => told++);
    try {
      serveToken(() => json({ token: null, expiresAt: null, familyId: null, session: "revoked" }));
      expect(await getFamilyToken()).toBeNull();
      expect(familySessionState()).toBe("revoked");
      expect(told).toBe(1);

      clearFamilyToken();
      serveToken(() => json({ token: null, expiresAt: null, familyId: null, session: "none" }));
      expect(await getFamilyToken()).toBeNull();
      expect(familySessionState()).toBe("none");

      // A server from before `session` existed meant "none".
      clearFamilyToken();
      serveToken(() => json({ token: null, expiresAt: null, familyId: null }));
      expect(await getFamilyToken()).toBeNull();
      expect(familySessionState()).toBe("none");
      expect(told).toBe(1);
    } finally {
      off();
    }
  });

  test("a token is a session", async () => {
    serveToken(() => json({ token: "t", expiresAt: Math.floor(Date.now() / 1000) + 3600, familyId: "f", session: "ok" }));
    expect(await getFamilyToken()).toBe("t");
    expect(familySessionState()).toBe("ok");
  });
});

test.describe("the stored-family check", () => {
  test("without a token only the server's word counts; an unknown state signs nobody out", () => {
    expect(checkWithoutToken("revoked")).toBe("removed");
    expect(checkWithoutToken("none")).toBe("signed-out");
    expect(checkWithoutToken("unavailable")).toBeNull();
    expect(checkWithoutToken(null)).toBeNull();
    expect(checkWithoutToken("ok")).toBeNull();
  });

  test("the removed screen is shown for a removed device or a family that is gone, and nothing else", () => {
    expect(screenWasRemoved("removed")).toBe(true);
    expect(screenWasRemoved("gone")).toBe(true);
    for (const other of ["ok", "signed-out", null, undefined] as const) expect(screenWasRemoved(other)).toBe(false);
  });

  test("the hook asks about the session before it looks the family up, and the guard has no English toast", () => {
    const hooks = read("src", "hooks", "use-supabase-queries.ts");
    const start = hooks.indexOf("export function useValidateStoredFamily(");
    const body = hooks.slice(start, hooks.indexOf("\nexport function ", start + 1));
    const ask = body.indexOf("if (!token) return checkWithoutToken(familySessionState());");
    expect(ask).toBeGreaterThan(-1);
    expect(ask).toBeLessThan(body.indexOf('.from("families")'));
    // A failed token request is "don't know", not a sign-out.
    expect(body).toMatch(/token = await getFamilyToken\(\);\s*\}\s*catch\s*\{[\s\S]*?return null;/);

    const guard = read("src", "components", "auth-guard.tsx");
    expect(guard).not.toMatch(/reset on the server|re-imported/);
    expect(guard).not.toMatch(/toast\./);
    for (const key of ["screenRemovedTitle", "screenRemovedBody", "screenRemovedJoin"]) {
      expect(guard).toContain(`t("${key}")`);
    }
    expect(guard).toMatch(/onFamilySessionRevoked\(/);
  });
});

test.describe("the PIN prompt and the join page say what went wrong", () => {
  test("only a `valid: false` answer is a wrong PIN", async () => {
    expect(await readPinCheck(json({ valid: true }))).toBe("valid");
    expect(await readPinCheck(json({ valid: false }))).toBe("wrong");
    expect(await readPinCheck(json({ error: "rate_limited" }, 429))).toBe("rateLimited");
    expect(await readPinCheck(json({ error: "Failed to verify PIN" }, 500))).toBe("unavailable");
    expect(await readPinCheck(json({ error: "not authenticated" }, 401))).toBe("unavailable");
    expect(await readPinCheck(new Response("<html>bad gateway</html>", { status: 200 }))).toBe("unavailable");
  });

  test("a join failure names the code only when the code was the problem", () => {
    expect(joinFailureFromStatus(401)).toBe("code");
    expect(joinFailureFromStatus(400)).toBe("code");
    expect(joinFailureFromStatus(429)).toBe("rateLimited");
    expect(joinFailureFromStatus(500)).toBe("server");
    expect(joinFailureFromStatus(502)).toBe("server");
    expect(joinFailureMessageKey(new JoinFailedError("code"))).toBe("joinError");
    expect(joinFailureMessageKey(new JoinFailedError("rateLimited"))).toBe("joinRateLimited");
    expect(joinFailureMessageKey(new JoinFailedError("server"))).toBe("joinServerError");
    // A request that never got an answer is not a wrong code either.
    expect(joinFailureMessageKey(new TypeError("Failed to fetch"))).toBe("joinServerError");
  });

  test("the prompt, the hook and the page use them", () => {
    const pin = read("src", "components", "pin-guard.tsx");
    expect(pin).toMatch(/const outcome = await readPinCheck\(res\);/);
    expect(pin).toMatch(/t\("pinUnavailable"\)/);
    // The network failing is not a wrong PIN.
    expect(pin).toMatch(/catch \(err\) \{[\s\S]*?setError\("unavailable"\);/);
    const hooks = read("src", "hooks", "use-supabase-queries.ts");
    expect(hooks).toMatch(/throw new JoinFailedError\(joinFailureFromStatus\(response\.status\)\);/);
    const page = read("src", "app", "join", "page.tsx");
    expect(page).toMatch(/setError\(t\(joinFailureMessageKey\(err\)\)\);/);
  });
});
