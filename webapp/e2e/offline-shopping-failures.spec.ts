import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { STALE_SYNCING_MS, drainableOperations, staleSyncingIds } from "../src/lib/offline-db";
import { rollbackItem } from "../src/lib/optimistic-list";
import type { OfflineQueueOperation } from "../src/types/offline";
import { codeOnly } from "./source-helpers";

/**
 * The shopping list's offline queue and its optimistic edits, where a failure
 * used to leave the screen showing something that never happened.
 *
 *  - A reload while a drain was sending left its rows on "syncing". Nothing
 *    ever looked at a syncing row again — the reads skipped them and no
 *    count showed them — so those edits were never sent.
 *  - A row that had failed `maxRetries` times was still sent by every
 *    automatic drain, because the drain read "failed" rows as pending.
 *  - A tick, quantity change or delete made online changed the list at once
 *    and, when the request failed, left it changed: in the cache and in the
 *    offline copy that survives a reload.
 *
 * The IndexedDB and React halves need a browser; the decisions are pure and
 * tested here, and a source check holds the hooks to calling them.
 */

const NOW = 1_800_000_000_000;

function op(id: string, status: OfflineQueueOperation["status"], extra: Partial<OfflineQueueOperation> = {}): OfflineQueueOperation {
  return {
    id,
    type: "update",
    table: "shopping_items",
    timestamp: NOW - 10_000,
    familyId: "f",
    data: { serverId: `item-${id}`, payload: { checked: true } },
    retryCount: 0,
    status,
    ...extra,
  };
}

test.describe("the offline queue", () => {
  test("a row left syncing by an earlier page is put back; one being sent now is not", () => {
    const ops = [
      op("old-build", "syncing"), // marked before syncStartedAt existed
      op("reloaded", "syncing", { syncStartedAt: NOW - STALE_SYNCING_MS - 1 }),
      op("in-flight", "syncing", { syncStartedAt: NOW - 5_000 }),
      op("waiting", "pending"),
      op("gave-up", "failed", { retryCount: 3 }),
    ];
    expect(staleSyncingIds(ops, NOW)).toEqual(["old-build", "reloaded"]);
  });

  test("an automatic drain sends pending rows only; a retry the user asked for sends failed ones too", () => {
    const ops = [op("a", "pending"), op("b", "failed", { retryCount: 3 }), op("c", "syncing", { syncStartedAt: NOW })];
    expect(drainableOperations(ops, { retryFailed: false }).map((o) => o.id)).toEqual(["a"]);
    expect(drainableOperations(ops, { retryFailed: true }).map((o) => o.id)).toEqual(["a", "b"]);
  });

  test("the hook recovers stale rows, stamps what it sends, and retries failed rows only on request", () => {
    const hook = codeOnly(readFileSync(join(__dirname, "..", "src", "hooks", "use-offline-queue.ts"), "utf8"));
    expect(hook).toMatch(/await recoverStaleSyncing\(familyId\)/);
    expect(hook).toMatch(/status: "syncing", syncStartedAt: Date\.now\(\)/);
    expect(hook).toMatch(/getPendingOperations\(familyId, \{ retryFailed \}\)/);
    const shopping = codeOnly(readFileSync(join(__dirname, "..", "src", "hooks", "use-offline-shopping.ts"), "utf8"));
    expect(shopping).toMatch(/processQueue\(\{ retryFailed: true \}\)/);
    // The dead helper is gone: it deleted "syncing" rows, i.e. unsent edits.
    const db = readFileSync(join(__dirname, "..", "src", "lib", "offline-db.ts"), "utf8");
    expect(db).not.toMatch(/clearSyncedOperations/);
  });
});

test.describe("an online edit whose request fails", () => {
  type Item = { id: string; name: string; checked: boolean };
  const milk: Item = { id: "1", name: "Milk", checked: false };
  const bread: Item = { id: "2", name: "Bread", checked: false };
  const eggs: Item = { id: "3", name: "Eggs", checked: false };

  test("a tick is put back as it was, leaving other items' changes alone", () => {
    const before = [milk, bread, eggs];
    // Milk ticked (the failing edit); bread renamed by a change that succeeded meanwhile.
    const now = [{ ...milk, checked: true }, { ...bread, name: "Rye bread" }, eggs];
    expect(rollbackItem(now, before, "1")).toEqual([milk, { ...bread, name: "Rye bread" }, eggs]);
  });

  test("a delete brings the item back where it was", () => {
    const before = [milk, bread, eggs];
    expect(rollbackItem([milk, eggs], before, "2")).toEqual([milk, bread, eggs]);
    expect(rollbackItem([milk], before, "3")).toEqual([milk, eggs]);
  });

  test("nothing to put back changes nothing", () => {
    expect(rollbackItem(undefined, [milk], "1")).toBeUndefined();
    const now = [milk];
    expect(rollbackItem(now, undefined, "1")).toBe(now);
    expect(rollbackItem(now, [bread], "1")).toBe(now);
  });

  test("the update and delete hooks roll back, refetch and report the failure", () => {
    const src = codeOnly(readFileSync(join(__dirname, "..", "src", "hooks", "use-offline-shopping.ts"), "utf8"));
    for (const name of ["useOfflineUpdateShoppingItem", "useOfflineDeleteShoppingItem"]) {
      const start = src.indexOf(`export function ${name}(`);
      const body = src.slice(start, src.indexOf("export function", start + 1));
      expect(body, name).toMatch(/catch \(err\) \{[\s\S]*?undoOptimistic\(\);[\s\S]*?throw err;/);
    }
    expect(src).toMatch(/rollbackItem\(/);
    expect(src).toMatch(/invalidateQueries\(\{ queryKey: qk \}\)/);
    // The page tells the user when a quantity change fails, as it does for a tick.
    const page = codeOnly(readFileSync(join(__dirname, "..", "src", "app", "shopping", "page.tsx"), "utf8"));
    const qty = page.slice(page.indexOf("const handleUpdateItemQuantity"), page.indexOf("const handleDeleteItem"));
    expect(qty).toMatch(/catch \{\s*toast\.error\(t\("toastUpdateFailed"\)\);/);
  });
});
