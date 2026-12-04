import { test, expect } from "@playwright/test";
import { saveDraftsOnce } from "../src/lib/setup-people-save";

/**
 * The first-run people step sends each person at most once successfully.
 * It used to send everyone with Promise.all: one failure kept the step on
 * screen, and pressing Continue again created everyone who had already been
 * saved a second time.
 */

const drafts = [{ id: "a" }, { id: "b" }, { id: "c" }];

test("a retry after a partial failure sends only the drafts that failed", async () => {
  const created: string[] = [];
  let failB = true;
  const create = async (d: { id: string }) => {
    if (d.id === "b" && failB) throw new Error("network");
    created.push(d.id);
  };

  const first = await saveDraftsOnce(drafts, new Set(), create);
  expect([...first.saved].sort()).toEqual(["a", "c"]);
  expect(first.errors).toHaveLength(1);

  failB = false;
  const second = await saveDraftsOnce(drafts, first.saved, create);
  expect(second.errors).toEqual([]);
  expect([...second.saved].sort()).toEqual(["a", "b", "c"]);
  // a and c once each, b once: nobody twice.
  expect(created.sort()).toEqual(["a", "b", "c"]);
});

test("a round with everything saved already sends nothing", async () => {
  let calls = 0;
  const round = await saveDraftsOnce(drafts, new Set(["a", "b", "c"]), async () => {
    calls++;
  });
  expect(calls).toBe(0);
  expect(round.errors).toEqual([]);
});

test("a draft added after the failure is sent with the retry", async () => {
  const created: string[] = [];
  const round = await saveDraftsOnce([...drafts, { id: "d" }], new Set(["a", "b", "c"]), async (d) => {
    created.push(d.id);
  });
  expect(created).toEqual(["d"]);
  expect(round.saved.has("d")).toBe(true);
});
