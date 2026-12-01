/**
 * The shopping list mirrored from the household's Lists app, through the
 * Integration API (PUT /api/integration/v1/lists/shopping).
 *
 * The Lists app — a small standalone web app the household uses on phones —
 * is the source of truth for the shopping list, and Kinboard's list is the
 * wall display. Like the pocket-money ledger sync, the push is the FULL
 * state, not a stream of changes: `[{ name, checked }]` in the app's order,
 * reconciled onto `shopping_items` until the family's list matches. That
 * shape makes the endpoint safe to call after every edit — a repeat push is
 * a no-op by construction and answers with zero counts, so no
 * Idempotency-Key is needed (RFC-001 §3's keys protect operations that act
 * per call; this one asserts a state).
 *
 * How a pushed item keeps its row: the wire carries no ids, so identity is
 * the name. A row whose name matches a pushed item is kept — ticked or
 * unticked as pushed — and a name that changed is paired with the leftover
 * row at the same position, so a rename in the app renames the row here
 * rather than deleting and re-adding it. Rows nothing pairs with are
 * deleted; pushed items nothing pairs with are inserted.
 *
 * Order is part of the state. The board reads the list newest-first
 * (`created_at` descending), so a kept row's place is its timestamp: when
 * the pushed order is not the order the rows already stand in, the rows are
 * re-stamped into the pushed order (counted as `adopted` — the row was
 * taken over into the pushed ordering without its text or tick changing).
 * An insert between two kept rows takes a timestamp between theirs, so a
 * single added item disturbs nothing else's place.
 *
 * `reconcileShoppingList` takes its store as a dependency so every rule is
 * tested against fakes (e2e/integration-shopping-sync.spec.ts); the live
 * store is below it.
 */

import { createAdminClient } from "@/lib/db/server";
import { itemSummary } from "@/lib/integration-lists";

/** Enough for a household's list; the list route caps reads at the same. */
export const SHOPPING_SYNC_MAX_ITEMS = 500;

export interface ShoppingItemInput {
  name: string;
  checked: boolean;
}

export interface ShoppingRow {
  id: string;
  name: string;
  checked: boolean;
  /** ISO timestamp; the board's order is this, descending. */
  createdAt: string;
}

export interface ShoppingSyncDeps {
  /** The family's rows, in the board's order (newest first). */
  listItems: (familyId: string) => Promise<ShoppingRow[]>;
  insertItem: (
    familyId: string,
    item: ShoppingItemInput,
    createdAt: string,
  ) => Promise<{ id: string }>;
  updateItem: (
    familyId: string,
    id: string,
    patch: { name?: string; checked?: boolean; createdAt?: string },
  ) => Promise<void>;
  deleteItem: (familyId: string, id: string) => Promise<void>;
  /** Injectable for the specs; the live store uses the wall clock. */
  now?: () => Date;
}

export interface ShoppingSyncResult {
  status: number;
  body: Record<string, unknown>;
}

const fail = (error: string): ShoppingSyncResult =>
  ({ status: 400, body: { error, code: "invalid_request" } });

/** The body, checked: the Lists app's full shopping state, or the 400. */
export function parseShoppingSyncBody(body: unknown):
  | { ok: true; items: ShoppingItemInput[] }
  | { ok: false; error: string } {
  const raw: unknown = Array.isArray(body)
    ? body
    : (body && typeof body === "object" ? (body as Record<string, unknown>).items : undefined);
  if (!Array.isArray(raw)) {
    return { ok: false, error: "items must be an array of { name, checked }" };
  }
  if (raw.length > SHOPPING_SYNC_MAX_ITEMS) {
    return { ok: false, error: `items must list at most ${SHOPPING_SYNC_MAX_ITEMS} items` };
  }
  const items: ShoppingItemInput[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, error: "each item must be an object { name, checked }" };
    }
    const e = entry as Record<string, unknown>;
    const name = itemSummary(e.name);
    if (!name) {
      return { ok: false, error: "each item's name must be 1–300 characters" };
    }
    if (typeof e.checked !== "boolean") {
      return { ok: false, error: "each item's checked must be true or false" };
    }
    items.push({ name, checked: e.checked });
  }
  return { ok: true, items };
}

const nameKey = (name: string) => name.trim().toLowerCase();

interface Slot {
  item: ShoppingItemInput;
  row: ShoppingRow | null;
}

/**
 * Make the family's shopping list match the pushed state. Everything is
 * validated before anything is written, and every store call is scoped to
 * the token's family — a push can only ever move its own household's list.
 */
export async function reconcileShoppingList(
  input: { familyId: string; body: unknown },
  deps: ShoppingSyncDeps,
): Promise<ShoppingSyncResult> {
  const parsed = parseShoppingSyncBody(input.body);
  if (!parsed.ok) return fail(parsed.error);
  const desired = parsed.items;

  const existing = await deps.listItems(input.familyId);

  // ── pairing: name first, then position ────────────────────────────────
  const byName = new Map<string, ShoppingRow[]>();
  for (const row of existing) {
    const key = nameKey(row.name);
    byName.set(key, [...(byName.get(key) ?? []), row]);
  }
  const used = new Set<string>();
  const slots: Slot[] = desired.map((item) => {
    const queue = byName.get(nameKey(item.name)) ?? [];
    const row = queue.find((r) => !used.has(r.id)) ?? null;
    if (row) used.add(row.id);
    return { item, row };
  });
  // What is left over on each side pairs up in order: that is a rename in
  // the app (the row keeps its identity, its text changes), not a delete
  // plus an insert.
  const leftoverRows = existing.filter((r) => !used.has(r.id));
  let li = 0;
  for (const slot of slots) {
    if (!slot.row && li < leftoverRows.length) {
      slot.row = leftoverRows[li++];
      used.add(slot.row.id);
    }
  }
  const doomed = existing.filter((r) => !used.has(r.id));

  // ── order: the pushed order against the rows' standing order ─────────
  const standingOrder = existing.map((r) => r.id);
  const pushedOrder = slots.filter((s) => s.row).map((s) => s.row!.id);
  const standingPaired = standingOrder.filter((id) => pushedOrder.includes(id));
  const orderDiffers = pushedOrder.some((id, i) => standingPaired[i] !== id);

  const now = (deps.now ?? (() => new Date()))();
  const slotMs = (i: number) => now.getTime() - i * 1000;

  // Timestamps for inserts when the standing order already serves: an
  // insert sits between its neighbours, before the first, or after the
  // last. If two neighbours stand too close together to fit the inserts
  // between them, the whole list is re-stamped instead.
  let restamp = orderDiffers;
  const insertAt = new Map<number, string>();
  if (!restamp) {
    for (let i = 0; i < slots.length; i++) {
      if (slots[i].row) continue;
      let before: ShoppingRow | null = null;
      let after: ShoppingRow | null = null;
      for (let j = i - 1; j >= 0; j--) if (slots[j].row) { before = slots[j].row; break; }
      for (let j = i + 1; j < slots.length; j++) if (slots[j].row) { after = slots[j].row; break; }
      // Consecutive inserts share the same neighbours; count this one's
      // place among them so they land in order.
      let runStart = i;
      while (runStart > 0 && !slots[runStart - 1].row) runStart--;
      let runEnd = i;
      while (runEnd < slots.length - 1 && !slots[runEnd + 1].row) runEnd++;
      const place = i - runStart;
      const runLength = runEnd - runStart + 1;
      if (before && after) {
        const hi = Date.parse(before.createdAt);
        const lo = Date.parse(after.createdAt);
        if (hi - lo <= runLength) { restamp = true; break; }
        insertAt.set(i, new Date(hi - Math.floor(((hi - lo) * (place + 1)) / (runLength + 1))).toISOString());
      } else if (after) {
        insertAt.set(i, new Date(Date.parse(after.createdAt) + (runLength - place) * 1000).toISOString());
      } else if (before) {
        insertAt.set(i, new Date(Date.parse(before.createdAt) - (place + 1) * 1000).toISOString());
      } else {
        insertAt.set(i, new Date(slotMs(i)).toISOString());
      }
    }
  }

  // ── apply ──────────────────────────────────────────────────────────────
  let adopted = 0;
  let inserted = 0;
  let updated = 0;

  for (let i = 0; i < slots.length; i++) {
    const { item, row } = slots[i];
    if (!row) {
      const createdAt = restamp ? new Date(slotMs(i)).toISOString() : insertAt.get(i)!;
      await deps.insertItem(input.familyId, item, createdAt);
      inserted += 1;
      continue;
    }
    const patch: { name?: string; checked?: boolean; createdAt?: string } = {};
    if (row.name !== item.name) patch.name = item.name;
    if (row.checked !== item.checked) patch.checked = item.checked;
    if (restamp) {
      const target = new Date(slotMs(i)).toISOString();
      if (row.createdAt !== target) patch.createdAt = target;
    }
    if (Object.keys(patch).length === 0) continue;
    await deps.updateItem(input.familyId, row.id, patch);
    if (patch.name !== undefined || patch.checked !== undefined) updated += 1;
    else adopted += 1;
  }

  for (const row of doomed) {
    await deps.deleteItem(input.familyId, row.id);
  }

  return {
    status: 200,
    body: {
      adopted,
      inserted,
      updated,
      deleted: doomed.length,
      total: desired.length,
    },
  };
}

// ── the live store ─────────────────────────────────────────────────────────

export const liveShoppingSyncDeps: ShoppingSyncDeps = {
  async listItems(familyId) {
    const { data, error } = await (createAdminClient() as any)
      .from("shopping_items")
      .select("id, name, checked, created_at")
      .eq("family_id", familyId)
      .order("created_at", { ascending: false });
    if (error) throw error;
    return (data ?? []).map((r: Record<string, unknown>) => ({
      id: String(r.id),
      name: String(r.name ?? ""),
      checked: r.checked === true,
      createdAt: String(r.created_at),
    }));
  },
  async insertItem(familyId, item, createdAt) {
    const { data, error } = await (createAdminClient() as any)
      .from("shopping_items")
      .insert({ family_id: familyId, name: item.name, checked: item.checked, created_at: createdAt })
      .select("id")
      .single();
    if (error) throw error;
    return { id: String(data.id) };
  },
  async updateItem(familyId, id, patch) {
    const row: Record<string, unknown> = {};
    if (patch.name !== undefined) row.name = patch.name;
    if (patch.checked !== undefined) row.checked = patch.checked;
    if (patch.createdAt !== undefined) row.created_at = patch.createdAt;
    const { error } = await (createAdminClient() as any)
      .from("shopping_items")
      .update(row)
      .eq("id", id)
      .eq("family_id", familyId);
    if (error) throw error;
  },
  async deleteItem(familyId, id) {
    const { error } = await (createAdminClient() as any)
      .from("shopping_items")
      .delete()
      .eq("id", id)
      .eq("family_id", familyId);
    if (error) throw error;
  },
};
