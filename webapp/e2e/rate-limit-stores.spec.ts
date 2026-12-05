import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import * as limiter from "../src/lib/rate-limit";

/**
 * Anonymous traffic must not be able to lock out callers that are signed in.
 *
 * The limiter used to keep one map with a fixed size and refuse every new key
 * once it was full. Keys derived from a client's address or from a value the
 * client chooses can be minted by anyone, so a few thousand junk requests
 * filled the map, and from then on the first request of a real integration
 * token, the first write after a run of reads, and an assistant refreshing
 * its OAuth token were all answered 429 for as long as the junk stayed in
 * its window (an hour, for client registration).
 *
 * Now there are two stores. Keys only a signed-in caller or the server can
 * produce (a token id, a family, a session, a fixed `global:` name) live in
 * one; keys anyone can produce (an address, a hardware id) live in the other,
 * which makes room for a newcomer by dropping its oldest idle entries instead
 * of refusing everybody.
 */

// Written against the old module too, where only `hitLimit` exists, so the
// test fails on the behaviour rather than on a missing export.
const anonymous: typeof limiter.hitLimit =
  (limiter as { hitAnonymousLimit?: typeof limiter.hitLimit }).hitAnonymousLimit ?? limiter.hitLimit;

const FLOOD = 5_000;

test("a full anonymous store still admits a signed-in token and an OAuth refresh", () => {
  for (let i = 0; i < FLOOD; i++) {
    // An hour-long window, like client registration: nothing ages out.
    anonymous(`oauth-register:junk-${i}-${Math.random()}`, 10, 60 * 60_000);
  }

  const token = `tok-${Math.random()}`;
  expect(limiter.hitLimit(`integration:${token}:read`, 120, 60_000).limited, "an integration token's first read").toBe(false);
  expect(limiter.hitLimit(`integration:${token}:write`, 30, 60_000).limited, "the same token's first write").toBe(false);
  expect(anonymous("oauth-token:198.51.100.23", 60, 60_000).limited, "an assistant refreshing its token").toBe(false);
  expect(anonymous(`join:ip:203.0.113.${Math.floor(Math.random() * 200)}`, 10, 60_000).limited, "a household joining a screen").toBe(false);
});

test("a flood of anonymous keys cannot reset a signed-in token's count", () => {
  const token = `integration:tok-${Math.random()}:write`;
  for (let i = 0; i < 3; i++) limiter.hitLimit(token, 3, 60_000);
  expect(limiter.hitLimit(token, 3, 60_000).limited).toBe(true);
  for (let i = 0; i < FLOOD; i++) anonymous(`flood:${i}-${Math.random()}`, 10, 60_000);
  expect(limiter.hitLimit(token, 3, 60_000).limited, "the token's bucket survived the flood").toBe(true);
});

test("an anonymous key over its limit stays limited while the store is under churn below capacity", () => {
  const key = `oauth-register:203.0.113.${Math.floor(Math.random() * 200)}-${Math.random()}`;
  for (let i = 0; i < 10; i++) anonymous(key, 10, 60 * 60_000);
  expect(anonymous(key, 10, 60 * 60_000).limited).toBe(true);
  for (let i = 0; i < 100; i++) anonymous(`churn:${i}-${Math.random()}`, 10, 60_000);
  expect(anonymous(key, 10, 60 * 60_000).limited).toBe(true);
});

test("every caller keyed on something a client controls uses the anonymous store", () => {
  // Classification of each limiter call; a new call keyed on an address or a
  // client-chosen value must not land in the store anonymous traffic cannot
  // touch, or that store can be filled again.
  const src = (...p: string[]) => readFileSync(join(__dirname, "..", "src", ...p), "utf8");
  const anonymousKeys: Array<[string[], string]> = [
    [["app", "api", "oauth", "authorize", "route.ts"], "oauth-authorize:"],
    [["app", "api", "oauth", "register", "route.ts"], "oauth-register:"],
    [["app", "api", "oauth", "token", "route.ts"], "oauth-token:"],
    [["app", "api", "session", "join", "route.ts"], "join:ip:"],
    [["app", "api", "session", "join", "route.ts"], "join:hw:"],
    [["app", "api", "session", "resume", "route.ts"], "resume:"],
    [["app", "api", "session", "recognize", "route.ts"], "recognize:"],
    [["app", "api", "session", "create", "route.ts"], "create:ip:"],
    [["app", "api", "import", "route.ts"], "import:ip:"],
  ];
  for (const [path, prefix] of anonymousKeys) {
    // hitAnonymousLimit, or reserveAnonymousLimit (the same store, with a refund).
    const text = src(...path);
    expect(text.includes(`hitAnonymousLimit(\`${prefix}`) || text.includes(`reserveAnonymousLimit(\`${prefix}`), `${path.join("/")} ${prefix}`).toBe(true);
  }
});

test.describe("the anonymous store's eviction", () => {
  const CAP: number = (limiter as { ANONYMOUS_CAPACITY?: number }).ANONYMOUS_CAPACITY ?? 4096;
  const HOUR = 60 * 60_000;

  /** Fill the store with live, hour-long buckets, one hit each, oldest first. */
  function fill(tag: string, limit: number): string[] {
    const keys = Array.from({ length: CAP }, (_, i) => `${tag}-${i}`);
    for (const k of keys) anonymous(k, limit, HOUR);
    return keys;
  }

  test("a hit moves a key to the back, so the least recently used is dropped", () => {
    const keys = fill(`lru-${Math.random()}`, 2);
    // keys[0] is the oldest; touching it makes keys[1] the oldest.
    expect(anonymous(keys[0], 2, HOUR).limited).toBe(false);
    anonymous(`newcomer-${Math.random()}`, 2, HOUR);
    expect(anonymous(keys[0], 2, HOUR).limited, "the touched bucket kept its two hits").toBe(true);
    expect(anonymous(keys[1], 2, HOUR).limited, "the untouched oldest was the one dropped").toBe(false);
  });

  test("an expired entry is dropped before any live one, however recently it was used", async () => {
    const keys = fill(`exp-${Math.random()}`, 1);
    // A short-window key, used last of all, then left to expire.
    anonymous(`short-${Math.random()}`, 5, 30);
    await new Promise((r) => setTimeout(r, 60));
    anonymous(`newcomer-${Math.random()}`, 1, HOUR);
    // keys[0] made room for the short key; keys[1] is now the oldest live one.
    expect(anonymous(keys[1], 1, HOUR).limited, "the oldest live bucket is still counting").toBe(true);
  });

  test("a bucket keeps its own window through a sweep with a shorter one", async () => {
    const key = `window-${Math.random()}`;
    anonymous(key, 2, HOUR);
    anonymous(key, 2, HOUR);
    await new Promise((r) => setTimeout(r, 60));
    limiter.sweepIdle(50);
    expect(anonymous(key, 2, HOUR).limited).toBe(true);
  });
});

/**
 * Every `hitLimit(` call in src/ must be keyed on something only a signed-in
 * caller or the server produces. The key is the first argument; each value
 * interpolated into it (or passed to a `…LimitKey()` helper) must be one of
 * these, and a plain string must be a fixed `global:` name. An address, a
 * header or a body field belongs in `hitAnonymousLimit`.
 */
const TRUSTED_KEY_PARTS = new Set([
  "tokenId", "context.tokenId", "auth.context.tokenId",
  "familyId", "auth.session.familyId", "auth.session.sessionId",
  // The service name of /services/{service}, only after the route matched
  // it to a known service, and always under the token's id.
  "service",
  // `isRead ? "read" : "write"`: a choice between two fixed words.
  "isRead",
]);

function firstArgument(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    if ((c === "," && depth === 1) || depth === 0) return text.slice(open + 1, i).trim();
  }
  return text.slice(open + 1).trim();
}

function untrustedParts(arg: string): string[] {
  if (/^"global:[a-z-]+"$/.test(arg)) return [];
  const parts: string[] = [];
  const helper = /^([A-Za-z]+LimitKey)\(([^()]*)\)$/.exec(arg);
  if (helper) parts.push(helper[2].trim());
  else if (arg.startsWith("`") && arg.endsWith("`")) {
    for (const m of arg.matchAll(/\$\{([^}]*)\}/g)) {
      // Drop string literals and the ternary's punctuation; keep identifiers.
      const ids = m[1].replace(/"[^"]*"/g, " ").split(/[^A-Za-z0-9_.]+/).filter(Boolean);
      parts.push(...ids);
    }
  } else {
    parts.push(arg);
  }
  return parts.filter((p) => !TRUSTED_KEY_PARTS.has(p));
}

test("no hitLimit or reserveLimit call is keyed on an address, a header or a body field", () => {
  const SRC = join(__dirname, "..", "src");
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
    });
  const offenders: string[] = [];
  let calls = 0;
  for (const file of walk(SRC)) {
    // The limiter itself: reserveLimit passes its own key on to hitLimit.
    if (file.endsWith(join("lib", "rate-limit.ts"))) continue;
    const text = readFileSync(file, "utf8");
    // reserveLimit is hitLimit with a refund: the same trusted store.
    for (const m of text.matchAll(/(?<![A-Za-z.])(hitLimit|reserveLimit)\(/g)) {
      // The definition itself.
      if (text.slice(Math.max(0, m.index! - 9), m.index!) === "function ") continue;
      calls++;
      const arg = firstArgument(text, m.index! + m[1].length);
      const bad = untrustedParts(arg);
      if (bad.length || /clientIp|headers|body|ip\b/.test(arg)) offenders.push(`${file.slice(SRC.length + 1)}: ${arg}`);
    }
  }
  expect(calls, "found the call sites").toBeGreaterThan(10);
  expect(offenders).toEqual([]);
});
