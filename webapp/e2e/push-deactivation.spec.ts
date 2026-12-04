import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { deactivateGoneSubscriptions } from "../src/lib/push-sender";

/**
 * Deactivation used to be a boolean, set for *any* 4xx. That reads
 * backwards: a 400 or 401 from a push service is nearly always a complaint
 * about our request — a mistyped VAPID key, a bad payload — not news that
 * the device is gone. Since every subscription goes out with the same keys,
 * one such mistake unsubscribed every device in the family at once,
 * silently, with no way back but re-enabling notifications by hand on each.
 *
 * These reimplement the batch rule against the same table of status codes,
 * plus a source check that the shipped file still classifies them that way.
 */

type Verdict = "gone" | "suspect" | false;

function classify(statusCode: number | undefined): Verdict {
  if (statusCode === 404 || statusCode === 410) return "gone";
  if (statusCode === 401 || statusCode === 403) return false;
  if (statusCode === 413 || statusCode === 429) return false;
  if (statusCode && statusCode >= 400 && statusCode < 500) return "suspect";
  return false;
}

/** The rule sendPushToMultiple applies. */
function batchDeactivations(outcomes: Array<number | undefined | "ok">): number {
  const sent = outcomes.filter((o) => o === "ok").length;
  const verdicts = outcomes
    .filter((o): o is number | undefined => o !== "ok")
    .map((o) => classify(o));
  const gone = verdicts.filter((v) => v === "gone").length;
  const suspect = verdicts.filter((v) => v === "suspect").length;
  return gone + (sent > 0 ? suspect : 0);
}

test("the codes that mean the subscription is gone still deactivate", () => {
  expect(classify(404)).toBe("gone");
  expect(classify(410)).toBe("gone");
  expect(batchDeactivations([404, 410, "ok"])).toBe(2);
  // Even alone, with nothing sent, a 410 is definitive.
  expect(batchDeactivations([410])).toBe(1);
});

test("bad VAPID keys no longer wipe every device", () => {
  // The scenario: keys rotated wrong, so every device gets 401.
  expect(classify(401)).toBe(false);
  expect(classify(403)).toBe(false);
  expect(batchDeactivations([401, 401, 401, 401])).toBe(0);
});

test("a batch-wide 400 is treated as our bug, not four dead devices", () => {
  expect(batchDeactivations([400, 400, 400, 400])).toBe(0);
});

test("an ambiguous 4xx is trusted when other devices in the batch went through", () => {
  // One device failing 400 while three succeed really is that device.
  expect(batchDeactivations([400, "ok", "ok", "ok"])).toBe(1);
});

test("transient failures never deactivate", () => {
  for (const code of [429, 413, 500, 502, 503, 504, undefined]) {
    expect(classify(code), String(code)).toBe(false);
  }
  expect(batchDeactivations([500, 503, undefined])).toBe(0);
  // A rate-limited batch keeps everyone, even mixed with successes.
  expect(batchDeactivations([429, 429, "ok"])).toBe(0);
});

test("the shipped sender classifies these the same way", () => {
  const source = readFileSync(
    join(__dirname, "..", "src", "lib", "push-sender.ts"),
    "utf8",
  );
  // 401/403 must not deactivate.
  const authBlock = source.slice(source.indexOf("statusCode === 401"));
  expect(authBlock.slice(0, 600)).toContain("shouldDeactivate: false");
  // The generic 4xx must be suspect, not an outright deactivation.
  const genericBlock = source.slice(source.indexOf("statusCode >= 400"));
  expect(genericBlock.slice(0, 400)).toContain('shouldDeactivate: "suspect"');
  // And the batch must gate suspects on at least one success at a push
  // service: a desktop app's row (the outbox) proves nothing about our web
  // push request.
  expect(source).toContain("if (sentByPushService > 0)");
  expect(source).toMatch(/if \(!isDesktopTarget\(sub\)\) sentByPushService\+\+/);
});

test("the test-send button only deactivates on a definitive code", () => {
  const source = readFileSync(
    join(__dirname, "..", "src", "app", "api", "notifications", "send-test", "route.ts"),
    "utf8",
  );
  expect(source).toContain('result.shouldDeactivate === "gone"');
});

/**
 * What the callers do with the verdict. A subscription the push service
 * reports as gone (404/410, or a lone 4xx while the rest of the batch went
 * through) comes back from sendPushToMultiple in `deactivated`. Three senders — family messages, the
 * assistant's action requests and the debug trigger — ignored it, so a dead
 * endpoint was retried on every message. The update now lives in one helper
 * next to the sender, and every caller goes through it.
 */

const SRC = join(__dirname, "..", "src");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.tsx?$/.test(name) ? [p] : [];
  });
}

function fakeDb(error: unknown = null) {
  const calls: Array<{ table: string; values: unknown; ids: string[] }> = [];
  const db = {
    from: (table: string) => ({
      update: (values: unknown) => ({
        in: async (_col: string, ids: string[]) => {
          calls.push({ table, values, ids });
          return { error };
        },
      }),
    }),
  };
  return { db, calls };
}

test("the gone subscriptions are switched off, and nothing is written when there are none", async () => {
  const { db, calls } = fakeDb();
  await deactivateGoneSubscriptions(db, [], "test");
  expect(calls).toEqual([]);
  await deactivateGoneSubscriptions(db, ["s1", "s2"], "test");
  expect(calls).toEqual([{ table: "push_subscriptions", values: { is_active: false }, ids: ["s1", "s2"] }]);
});

test("a failed update never fails the send", async () => {
  const { db } = fakeDb({ message: "permission denied" });
  await expect(deactivateGoneSubscriptions(db, ["s1"], "test")).resolves.toBeUndefined();
  const throwing = { from: () => { throw new Error("no connection"); } };
  await expect(deactivateGoneSubscriptions(throwing, ["s1"], "test")).resolves.toBeUndefined();
});

test("every caller of sendPushToMultiple hands its result to deactivateGoneSubscriptions", () => {
  const callers = sources(SRC)
    .filter((p) => !p.endsWith(join("lib", "push-sender.ts")))
    .map((p) => ({ file: relative(SRC, p), text: readFileSync(p, "utf8") }))
    .filter(({ text }) => /await sendPushToMultiple\(/.test(text));
  expect(callers.length).toBeGreaterThanOrEqual(7);
  for (const { file, text } of callers) {
    const sends = text.match(/await sendPushToMultiple\(/g)!.length;
    const deactivations = (text.match(/deactivateGoneSubscriptions\([^,]+, result\.deactivated,/g) ?? []).length;
    expect(deactivations, file).toBe(sends);
  }
});
