import { test, expect } from "@playwright/test";
import {
  parseShoppingSyncBody,
  reconcileShoppingList,
  type ShoppingRow,
  type ShoppingSyncDeps,
} from "../src/lib/integration-shopping-sync";

/**
 * The Lists app's full-state shopping push (PUT /lists/shopping): the
 * reconcile rules run against an in-memory store that counts what it was
 * asked, so "nothing changed" is a count of zero writes, not an absence of
 * errors. The wire behaviour — auth, the real table, family isolation — is
 * in integration-shopping-sync-live.spec.ts.
 */

const FAMILY = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";
const NOW = new Date("2026-11-28T12:00:00.000Z");

const item = (name: string, checked = false) => ({ name, checked });
const push = (items: unknown[]) => ({ items });

test.describe("parseShoppingSyncBody", () => {
  test("accepts { items } and a bare array, and trims names", () => {
    expect(parseShoppingSyncBody(push([item("  Milk  ", true)]))).toEqual({
      ok: true, items: [{ name: "Milk", checked: true }],
    });
    expect(parseShoppingSyncBody([item("Eggs")])).toEqual({
      ok: true, items: [{ name: "Eggs", checked: false }],
    });
    expect(parseShoppingSyncBody(push([]))).toEqual({ ok: true, items: [] });
  });

  test("refuses what is not a shopping state", () => {
    const bad: unknown[] = [
      null, 42, {}, { items: "Milk" }, { items: [null] }, { items: ["Milk"] },
      push([item("")]), push([item("   ")]), push([{ name: "Milk" }]),
      push([{ name: "Milk", checked: 1 }]), push([{ name: "Milk", checked: "yes" }]),
      push([item("x".repeat(301))]),
      push(Array.from({ length: 501 }, (_, i) => item(`item ${i}`))),
    ];
    for (const body of bad) {
      expect(parseShoppingSyncBody(body).ok, JSON.stringify(body)?.slice(0, 80)).toBe(false);
    }
  });
});

// ── the reconcile, against a fake store ─────────────────────────────────────

class FakeStore implements ShoppingSyncDeps {
  rows = new Map<string, ShoppingRow & { familyId: string }>();
  writes = 0;
  private seq = 0;
  now = () => NOW;

  seed(familyId: string, name: string, checked: boolean, createdAt: string): string {
    const id = `row-${++this.seq}`;
    this.rows.set(id, { id, familyId, name, checked, createdAt });
    return id;
  }

  async listItems(familyId: string) {
    return [...this.rows.values()]
      .filter((r) => r.familyId === familyId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
      .map(({ id, name, checked, createdAt }) => ({ id, name, checked, createdAt }));
  }
  async insertItem(familyId: string, it: { name: string; checked: boolean }, createdAt: string) {
    this.writes += 1;
    const id = `row-${++this.seq}`;
    this.rows.set(id, { id, familyId, name: it.name, checked: it.checked, createdAt });
    return { id };
  }
  async updateItem(familyId: string, id: string, patch: { name?: string; checked?: boolean; createdAt?: string }) {
    this.writes += 1;
    const row = this.rows.get(id);
    if (!row || row.familyId !== familyId) throw new Error("foreign or missing row");
    if (patch.name !== undefined) row.name = patch.name;
    if (patch.checked !== undefined) row.checked = patch.checked;
    if (patch.createdAt !== undefined) row.createdAt = patch.createdAt;
  }
  async deleteItem(familyId: string, id: string) {
    this.writes += 1;
    const row = this.rows.get(id);
    if (!row || row.familyId !== familyId) throw new Error("foreign or missing row");
    this.rows.delete(id);
  }

  async board(familyId: string) {
    return (await this.listItems(familyId)).map((r) => ({ name: r.name, checked: r.checked }));
  }
}

const reconcile = (store: FakeStore, body: unknown, familyId = FAMILY) =>
  reconcileShoppingList({ familyId, body }, store);

test.describe("reconcileShoppingList", () => {
  test("a first push inserts the items, in the pushed order", async () => {
    const store = new FakeStore();
    const result = await reconcile(store, push([item("Milk"), item("Eggs", true), item("Bread")]));
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ adopted: 0, inserted: 3, updated: 0, deleted: 0, total: 3 });
    expect(await store.board(FAMILY)).toEqual([item("Milk"), item("Eggs", true), item("Bread")]);
  });

  test("the same push again changes nothing and reports zeros", async () => {
    const store = new FakeStore();
    const body = push([item("Milk"), item("Eggs", true)]);
    await reconcile(store, body);
    store.writes = 0;
    const again = await reconcile(store, body);
    expect(again.body).toMatchObject({ adopted: 0, inserted: 0, updated: 0, deleted: 0 });
    expect(store.writes).toBe(0);
  });

  test("rows already there are kept: a tick updates in place", async () => {
    const store = new FakeStore();
    const milk = store.seed(FAMILY, "Milk", false, "2026-11-01T00:00:00.000Z");
    const result = await reconcile(store, push([item("Milk", true)]));
    expect(result.body).toMatchObject({ adopted: 0, inserted: 0, updated: 1, deleted: 0 });
    expect([...store.rows.keys()]).toEqual([milk]);
    expect(await store.board(FAMILY)).toEqual([item("Milk", true)]);
  });

  test("a pushed order the rows do not stand in adopts them into it", async () => {
    const store = new FakeStore();
    const b = store.seed(FAMILY, "Bread", false, "2026-11-02T00:00:00.000Z");
    const a = store.seed(FAMILY, "Apples", false, "2026-11-01T00:00:00.000Z");
    // The board stands [Bread, Apples]; the push says [Apples, Bread].
    const result = await reconcile(store, push([item("Apples"), item("Bread")]));
    expect(result.body).toMatchObject({ inserted: 0, updated: 0, deleted: 0 });
    expect(result.body.adopted).toBeGreaterThan(0);
    expect([...store.rows.keys()].sort()).toEqual([a, b].sort());
    expect(await store.board(FAMILY)).toEqual([item("Apples"), item("Bread")]);
    // And once adopted, the same push is a no-op.
    store.writes = 0;
    expect((await reconcile(store, push([item("Apples"), item("Bread")]))).body)
      .toMatchObject({ adopted: 0, inserted: 0, updated: 0, deleted: 0 });
    expect(store.writes).toBe(0);
  });

  test("a rename renames the row at its position instead of replacing it", async () => {
    const store = new FakeStore();
    store.seed(FAMILY, "Milk", false, "2026-11-02T00:00:00.000Z");
    const eggs = store.seed(FAMILY, "Eggs", false, "2026-11-01T00:00:00.000Z");
    const result = await reconcile(store, push([item("Milk"), item("Brown eggs")]));
    expect(result.body).toMatchObject({ inserted: 0, updated: 1, deleted: 0 });
    expect(store.rows.get(eggs)?.name).toBe("Brown eggs");
    expect(await store.board(FAMILY)).toEqual([item("Milk"), item("Brown eggs")]);
  });

  test("an item the push leaves out is deleted; an empty push clears the list", async () => {
    const store = new FakeStore();
    store.seed(FAMILY, "Milk", false, "2026-11-02T00:00:00.000Z");
    store.seed(FAMILY, "Eggs", false, "2026-11-01T00:00:00.000Z");
    expect((await reconcile(store, push([item("Milk")]))).body).toMatchObject({ deleted: 1 });
    expect(await store.board(FAMILY)).toEqual([item("Milk")]);
    expect((await reconcile(store, push([]))).body).toMatchObject({ deleted: 1, total: 0 });
    expect(await store.board(FAMILY)).toEqual([]);
  });

  test("an insert lands between its neighbours without moving them", async () => {
    const store = new FakeStore();
    const milk = store.seed(FAMILY, "Milk", false, "2026-11-02T00:00:00.000Z");
    const bread = store.seed(FAMILY, "Bread", false, "2026-11-01T00:00:00.000Z");
    const before = { milk: store.rows.get(milk)?.createdAt, bread: store.rows.get(bread)?.createdAt };
    const result = await reconcile(store, push([item("Milk"), item("Eggs"), item("Bread")]));
    expect(result.body).toMatchObject({ adopted: 0, inserted: 1, updated: 0, deleted: 0 });
    expect(store.rows.get(milk)?.createdAt).toBe(before.milk);
    expect(store.rows.get(bread)?.createdAt).toBe(before.bread);
    expect(await store.board(FAMILY)).toEqual([item("Milk"), item("Eggs"), item("Bread")]);
  });

  test("another family's rows are never the store's business here", async () => {
    const store = new FakeStore();
    const foreign = store.seed(OTHER, "Milk", false, "2026-11-01T00:00:00.000Z");
    await reconcile(store, push([item("Eggs")]));
    expect(store.rows.get(foreign)).toMatchObject({ name: "Milk", checked: false });
    expect(await store.board(OTHER)).toEqual([item("Milk")]);
    expect(await store.board(FAMILY)).toEqual([item("Eggs")]);
  });

  test("a refused push writes nothing", async () => {
    const store = new FakeStore();
    store.seed(FAMILY, "Milk", false, "2026-11-01T00:00:00.000Z");
    const result = await reconcile(store, push([{ name: "Milk", checked: "yes" }]));
    expect(result.status).toBe(400);
    expect(store.writes).toBe(0);
    expect(await store.board(FAMILY)).toEqual([item("Milk")]);
  });
});
