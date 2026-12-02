import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  SHOPPING_SYNC_MAX_ITEMS, nameKey, parseShoppingSyncBody, reconcileShoppingList,
} from "../src/lib/integration-shopping-sync";
import { codeOnly } from "./source-helpers";

/**
 * PUT /lists/shopping, the part in TypeScript: the body's checks and how the
 * SQL function's answer becomes HTTP. Which items a push may touch — its own
 * only — and the guards are shopping_sync_apply()'s, tested on a real
 * database in integration-sync-db.spec.ts.
 */

const refused = (b: unknown) => {
  const r = parseShoppingSyncBody(b);
  return r.ok ? null : r.error;
};

test("a push parses: ids keep items apart, an item without one is known by its name", () => {
  const r = parseShoppingSyncBody({ items: [{ id: "a1", name: " Milk ", checked: false }, { name: "Bread", checked: true }, { id: 7, name: "Milk", checked: true }] });
  expect(r).toEqual({
    ok: true,
    value: {
      source: "integration", dryRun: false, allowMassDelete: false, adopt: false,
      items: [
        { external_id: "id:a1", name: "Milk", checked: false },
        { external_id: "name:bread", name: "Bread", checked: true },
        { external_id: "id:7", name: "Milk", checked: true },
      ],
    },
  });
  expect(nameKey("  Oat   Milk ")).toBe(nameKey("oat milk"));
  // A bare array is still a push, with every flag off.
  expect(parseShoppingSyncBody([{ name: "Eggs", checked: false }]).ok).toBe(true);
});

test("flags and source", () => {
  const r = parseShoppingSyncBody({ items: [], source: "my-lists.app", dry_run: true, allow_mass_delete: true, adopt: true });
  expect(r.ok && r.value).toMatchObject({ source: "my-lists.app", dryRun: true, allowMassDelete: true, adopt: true });
  expect(refused({ items: [], source: "has space" })).toMatch(/source/);
  expect(refused({ items: [], dry_run: "yes" })).toMatch(/dry_run/);
  expect(refused({ items: [], adopt: 1 })).toMatch(/adopt/);
});

test("refusals", () => {
  expect(refused({})).toMatch(/items must be an array/);
  expect(refused({ items: [{ name: "", checked: false }] })).toMatch(/name/);
  expect(refused({ items: [{ name: "Milk" }] })).toMatch(/checked/);
  expect(refused({ items: [{ name: "Milk", checked: false }, { name: "milk", checked: true }] })).toMatch(/listed twice; send each item's id/);
  expect(refused({ items: [{ id: "x", name: "A", checked: false }, { id: "x", name: "B", checked: false }] })).toMatch(/id x is listed twice/);
  expect(refused({ items: [{ id: {}, name: "A", checked: false }] })).toMatch(/id must be/);
  expect(refused({ items: Array.from({ length: SHOPPING_SYNC_MAX_ITEMS + 1 }, (_, i) => ({ id: i, name: `n${i}`, checked: false })) })).toMatch(/at most/);
});

test("the guard's refusal is a 409 that says nothing changed", async () => {
  const r = await reconcileShoppingList(
    { familyId: "fam", tokenId: "tok", tokenName: "Lists", body: { items: [] } },
    { apply: async () => ({ ok: false, error: "mass_delete", removing: 9, owned: 9, dry_run: false }) },
  );
  expect(r).toMatchObject({ status: 409, body: { code: "conflict", reason: "mass_delete", removing: 9, owned: 9 } });
  expect(String(r.body.error)).toContain("nothing was changed");
});

test("the PUT spends the assistant edit/delete budget, like every other destructive route", () => {
  const route = codeOnly(readFileSync(join(__dirname, "..", "src", "app", "api", "integration", "v1", "lists", "[list]", "route.ts"), "utf8"));
  const put = route.slice(route.indexOf("export async function PUT"));
  expect(put).toMatch(/destructiveLimitResponse\(context\)/);
});
