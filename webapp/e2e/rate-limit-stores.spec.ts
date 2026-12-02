import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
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
    expect(src(...path), `${path.join("/")} ${prefix}`).toContain(`hitAnonymousLimit(\`${prefix}`);
  }
});
