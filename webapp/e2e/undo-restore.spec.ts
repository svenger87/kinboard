import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { restoreFromBin } from "../src/lib/recycle-bin";

/**
 * "Undo" after a delete is a restore from the recycle bin.
 *
 * The delete of a task, note, birthday, recipe or meal entry is cancelled by
 * the soft-delete trigger and the row stays with deleted_at set. The undo
 * used to insert the snapshot again, with its old id — which collided with
 * the row that was still there (23505), so every undo ended in "Undo
 * failed". Birthdays and recipes also re-inserted their gift ideas,
 * ingredients and tags, which had never been deleted.
 */

test("restoreFromBin asks the bin to restore that row, and throws when it cannot", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const ok = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof fetch;
  await restoreFromBin("fam-1", "todos", "row-1", ok);
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe("/api/recycle-bin");
  expect(calls[0].init.method).toBe("POST");
  expect(JSON.parse(String(calls[0].init.body))).toEqual({
    family_id: "fam-1", table: "todos", id: "row-1", action: "restore",
  });

  const notFound = (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch;
  await expect(restoreFromBin("fam-1", "notes", "gone", notFound)).rejects.toThrow(/404/);
});

const PAGES: [file: string, table: string][] = [
  ["src/app/todos/page.tsx", "todos"],
  ["src/app/notes/page.tsx", "notes"],
  ["src/app/birthdays/page.tsx", "birthdays"],
  ["src/app/recipes/page.tsx", "recipes"],
  ["src/app/recipes/[id]/page.tsx", "recipes"],
  ["src/app/meals/page.tsx", "meal_plan_entries"],
];

for (const [file, table] of PAGES) {
  test(`${file}: the undo restores the ${table} row and re-inserts nothing`, () => {
    const src = readFileSync(resolve(__dirname, "..", file), "utf8");
    const at = src.indexOf("onUndo:");
    expect(at, "the page offers an undo").toBeGreaterThan(0);
    // The handler, up to the catch that follows it.
    const handler = src.slice(at, src.indexOf("} catch", at));
    expect(handler).toContain(`restoreFromBin(family.id, "${table}",`);
    expect(handler).not.toContain(".insert(");
  });
}
