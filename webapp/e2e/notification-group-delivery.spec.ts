import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { deliverGroups, type GroupStore } from "../src/lib/notifications/group-delivery";

/**
 * The notification processor's send loop (lib/notifications/group-delivery.ts).
 *
 * It used to mark every row of a run processed in one update after the last
 * group was sent, with no try/catch around a group and no look at that
 * update's error. Anything going wrong mid-run left every group already
 * pushed in that run unprocessed, and the next tick, 30 seconds later, pushed
 * them all again — and again, every tick, until the cause cleared.
 *
 * These run the loop against an in-memory queue, tick after tick, and count
 * the pushes each row caused.
 */

interface Row { id: string; family_id: string; notification_type: string }

function queue(rows: Row[]) {
  const processed = new Map(rows.map((r) => [r.id, false]));
  let failClaims = new Set<string>();
  const store: GroupStore = {
    async claim(ids) {
      if (ids.some((id) => failClaims.has(id))) throw new Error("update failed");
      const won = ids.filter((id) => processed.get(id) === false);
      for (const id of won) processed.set(id, true);
      return won;
    },
  };
  return {
    store,
    pending: () => rows.filter((r) => !processed.get(r.id)),
    isProcessed: (id: string) => processed.get(id),
    failClaimsFor: (ids: string[]) => { failClaims = new Set(ids); },
  };
}

function groupsOf(rows: Row[]): Row[][] {
  const m = new Map<string, Row[]>();
  for (const r of rows) {
    const key = `${r.family_id}:${r.notification_type}`;
    m.set(key, [...(m.get(key) ?? []), r]);
  }
  return [...m.values()];
}

const A = { id: "a1", family_id: "fam-a", notification_type: "todo_created" };
const B = { id: "b1", family_id: "fam-b", notification_type: "todo_created" };
const C = { id: "c1", family_id: "fam-c", notification_type: "shopping_collaborative" };
const quiet = () => {};

test.describe("one group's failure does not resend the others", () => {
  test("a group that throws before its push: the others are pushed once, over three ticks", async () => {
    const q = queue([A, B, C]);
    const pushes: string[] = [];
    let bBroken = true;
    const tick = () =>
      deliverGroups(groupsOf(q.pending()), async (group, claim) => {
        if (group[0].family_id === "fam-b" && bBroken) throw new Error("subscriptions unreadable");
        const rows = await claim();
        pushes.push(...rows.map((r) => r.id));
        return { sent: rows.length, failed: 0 };
      }, q.store, quiet);

    const first = await tick();
    expect(first).toEqual({ processed: 2, sent: 2, failed: 0, errors: 1 });
    await tick();
    expect(pushes.sort()).toEqual(["a1", "c1"]);
    // B was never pushed, so it waits for the next tick rather than being lost.
    expect(q.isProcessed("b1")).toBe(false);
    bBroken = false;
    await tick();
    expect(pushes.sort()).toEqual(["a1", "b1", "c1"]);
    await tick();
    expect(pushes.sort()).toEqual(["a1", "b1", "c1"]);
  });

  test("a group whose push throws after it was marked: not sent again on the next tick", async () => {
    const q = queue([A, B]);
    const attempts: string[] = [];
    const tick = () =>
      deliverGroups(groupsOf(q.pending()), async (group, claim) => {
        const rows = await claim();
        attempts.push(...rows.map((r) => r.id));
        if (group[0].family_id === "fam-a") throw new Error("push service exploded");
        return { sent: 1, failed: 0 };
      }, q.store, quiet);
    const first = await tick();
    expect(first.errors).toBe(1);
    await tick();
    await tick();
    // At most once: the row was recorded before the push, so a crash in the push loses it, never repeats it.
    expect(attempts.sort()).toEqual(["a1", "b1"]);
  });

  test("the mark itself fails: no push without a record, and the others still go", async () => {
    const q = queue([A, B]);
    const pushes: string[] = [];
    const tick = () =>
      deliverGroups(groupsOf(q.pending()), async (_group, claim) => {
        const rows = await claim();
        pushes.push(...rows.map((r) => r.id));
        return { sent: rows.length, failed: 0 };
      }, q.store, quiet);
    q.failClaimsFor(["a1"]);
    for (let i = 0; i < 4; i++) await tick();
    expect(pushes).toEqual(["b1"]);
    q.failClaimsFor([]);
    await tick();
    await tick();
    expect(pushes.sort()).toEqual(["a1", "b1"]);
  });

  test("nobody to tell: retired without a push, and not picked up again", async () => {
    const q = queue([A]);
    const res = await deliverGroups([[A]], async () => ({ sent: 0, failed: 0 }), q.store, quiet);
    expect(res).toEqual({ processed: 1, sent: 0, failed: 0, errors: 0 });
    expect(q.pending()).toEqual([]);
  });

  test("two overlapping runs over the same rows push each row once", async () => {
    const q = queue([A, B, C]);
    const pushes: string[] = [];
    const handler = async (_group: Row[], claim: () => Promise<Row[]>) => {
      const rows = await claim();
      pushes.push(...rows.map((r) => r.id));
      return { sent: rows.length, failed: 0 };
    };
    const snapshot = groupsOf(q.pending());
    await Promise.all([deliverGroups(snapshot, handler, q.store, quiet), deliverGroups(snapshot, handler, q.store, quiet)]);
    expect(pushes.sort()).toEqual(["a1", "b1", "c1"]);
  });

  test("a failure is logged with the family and the type, never the content", async () => {
    const q = queue([A]);
    const lines: string[] = [];
    await deliverGroups([[A]], async () => { throw new Error("boom"); }, q.store, (...args) => lines.push(args.join(" ")));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("fam-a");
    expect(lines[0]).toContain("todo_created");
    expect(lines[0]).toContain("boom");
  });
});

test("the processor sends through deliverGroups and claims before it pushes", () => {
  const route = readFileSync(join(__dirname, "..", "src", "app", "api", "cron", "process-notifications", "route.ts"), "utf8");
  expect(route).toMatch(/await deliverGroups\(groups\.values\(\), sendGroup,/);
  // The one update that used to run after every group was sent is gone.
  expect(route).not.toContain("processedIds");
  // The claim only takes rows nobody took yet, and its error is not ignored.
  expect(route).toMatch(/\.update\(\{ processed: true \}\)\s*\.in\("id", ids\)\s*\.eq\("processed", false\)\s*\.select\("id"\)/);
  const send = route.indexOf("await sendPushToMultiple(");
  const claim = route.indexOf("const claimed = await claim();");
  expect(claim).toBeGreaterThan(0);
  expect(claim).toBeLessThan(send);
});
