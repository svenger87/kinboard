/**
 * A shopping list kept in an outside app, mirrored through the Integration
 * API (PUT /api/integration/v1/lists/shopping).
 *
 * The push is the outside app's FULL list, `[{ id?, name, checked }]` in its
 * order. The list on the board is shared — people add to it on a screen,
 * Bring! adds to it, other integrations add to it — so the push manages
 * only the items it brought in itself, and the rules for that live in one
 * SQL function, `shopping_sync_apply()`
 * (docker/migrations/107_integration_sync.sql), one transaction per push:
 *
 *   - Each pushed item is known by its `id` in the outside app (or, when
 *     the app has none, by its name, case and spaces aside), per `source`.
 *     The pairings are `shopping_sync_items`. An item the board, Bring! or
 *     anything else added is never renamed, ticked or removed by a push.
 *     Nothing is paired by position.
 *   - A pushed item is changed on the board only when it differs from what
 *     was last pushed for it, so a tick made on the board stays until the
 *     outside app itself changes that item.
 *   - `adopt: true` lets an item take over a same-named row nobody owns and
 *     Bring! doesn't link, when exactly one exists — for a first push onto
 *     a list that already holds the app's items. Off by default.
 *   - `dry_run` runs the same code and rolls it back.
 *   - A push that would remove more than 20 of its own items, or the whole
 *     of a list of more than five, is refused (409) unless it says
 *     `allow_mass_delete: true`.
 *   - Each applied push that changed something is recorded, with the
 *     token, in `integration_sync_runs`.
 *
 * Removed items are deleted as a person deleting them on the board would
 * (shopping items have no recycle bin); one linked to Bring! is then
 * removed there too by the Bring! sync, as it would be from the board.
 */

import { createAdminClient } from "@/lib/db/server";
import { itemSummary } from "@/lib/integration-lists";
import { asJson } from "@/lib/db/json";

/** Enough for a household's list; the list route caps reads at the same. */
export const SHOPPING_SYNC_MAX_ITEMS = 500;
export const DEFAULT_SHOPPING_SOURCE = "integration";
const SOURCE_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

export interface ShoppingSyncItem {
  external_id: string;
  name: string;
  checked: boolean;
}

export interface ShoppingSyncRequest {
  source: string;
  items: ShoppingSyncItem[];
  dryRun: boolean;
  allowMassDelete: boolean;
  adopt: boolean;
}

export interface ShoppingSyncResult {
  status: number;
  body: Record<string, unknown>;
}

const fail = (status: number, code: string, error: string, extra: Record<string, unknown> = {}): ShoppingSyncResult =>
  ({ status, body: { error, code, ...extra } });

function flag(value: unknown): boolean | null {
  if (value === undefined || value === null) return false;
  return typeof value === "boolean" ? value : null;
}

/** An item's identity when the outside app sends no id: its name, case and spaces aside. */
export const nameKey = (name: string) => `name:${name.trim().replace(/\s+/g, " ").toLowerCase()}`;

/** The body, checked: the outside app's full list, or the 400 that says what is wrong. */
export function parseShoppingSyncBody(body: unknown):
  | { ok: true; value: ShoppingSyncRequest }
  | { ok: false; error: string } {
  const b: Record<string, unknown> = Array.isArray(body)
    ? { items: body }
    : (body && typeof body === "object" ? (body as Record<string, unknown>) : {});
  const raw = b.items;
  if (!Array.isArray(raw)) {
    return { ok: false, error: "items must be an array of { id?, name, checked }" };
  }
  if (raw.length > SHOPPING_SYNC_MAX_ITEMS) {
    return { ok: false, error: `items must list at most ${SHOPPING_SYNC_MAX_ITEMS} items` };
  }
  const dryRun = flag(b.dry_run);
  const allowMassDelete = flag(b.allow_mass_delete);
  const adopt = flag(b.adopt);
  if (dryRun === null) return { ok: false, error: "dry_run must be true or false" };
  if (allowMassDelete === null) return { ok: false, error: "allow_mass_delete must be true or false" };
  if (adopt === null) return { ok: false, error: "adopt must be true or false" };
  let source = DEFAULT_SHOPPING_SOURCE;
  if (b.source !== undefined && b.source !== null) {
    if (typeof b.source !== "string" || !SOURCE_SHAPE.test(b.source)) {
      return { ok: false, error: "source must be 1–100 letters, digits or . _ : - (a name for the outside app)" };
    }
    source = b.source;
  }

  const items: ShoppingSyncItem[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, error: "each item must be an object { id?, name, checked }" };
    }
    const e = entry as Record<string, unknown>;
    const name = itemSummary(e.name);
    if (!name) return { ok: false, error: "each item's name must be 1–300 characters" };
    if (typeof e.checked !== "boolean") {
      return { ok: false, error: "each item's checked must be true or false" };
    }
    let externalId: string;
    if (e.id === undefined || e.id === null) {
      externalId = nameKey(name);
    } else if ((typeof e.id === "string" && e.id.trim().length > 0 && e.id.length <= 200) || (typeof e.id === "number" && Number.isSafeInteger(e.id))) {
      externalId = `id:${String(e.id)}`;
    } else {
      return { ok: false, error: "an item's id must be a string of 1–200 characters or an integer" };
    }
    if (seen.has(externalId)) {
      return {
        ok: false,
        error: e.id === undefined || e.id === null
          ? `"${name}" is listed twice; send each item's id from the outside app to tell them apart`
          : `id ${String(e.id)} is listed twice`,
      };
    }
    seen.add(externalId);
    items.push({ external_id: externalId, name, checked: e.checked });
  }
  return { ok: true, value: { source, items, dryRun, allowMassDelete, adopt } };
}

export interface ShoppingSyncDeps {
  apply: (args: {
    familyId: string; request: ShoppingSyncRequest; tokenId: string; tokenName: string;
  }) => Promise<Record<string, unknown>>;
}

export async function reconcileShoppingList(
  input: { familyId: string; tokenId: string; tokenName: string; body: unknown },
  deps: ShoppingSyncDeps,
): Promise<ShoppingSyncResult> {
  const parsed = parseShoppingSyncBody(input.body);
  if (!parsed.ok) return fail(400, "invalid_request", parsed.error);
  const answer = await deps.apply({
    familyId: input.familyId, request: parsed.value, tokenId: input.tokenId, tokenName: input.tokenName,
  });
  if (answer.ok === true) {
    const { ok: _ok, ...rest } = answer;
    return { status: 200, body: { ...rest, source: parsed.value.source, total: parsed.value.items.length } };
  }
  if (answer.error === "mass_delete") {
    return fail(409, "conflict",
      "This push would remove more of the items it added than a sync normally does; nothing was changed. Check it with dry_run, and send allow_mass_delete: true if it is meant.",
      { reason: "mass_delete", removing: answer.removing, owned: answer.owned, dry_run: answer.dry_run });
  }
  throw new Error(`shopping_sync_apply answered ${JSON.stringify(answer).slice(0, 200)}`);
}

export const liveShoppingSyncDeps: ShoppingSyncDeps = {
  async apply({ familyId, request, tokenId, tokenName }) {
    const { data, error } = await createAdminClient().rpc("shopping_sync_apply", {
      p_family_id: familyId,
      p_source: request.source,
      p_items: asJson(request.items),
      p_dry_run: request.dryRun,
      p_allow_mass_delete: request.allowMassDelete,
      p_adopt: request.adopt,
      p_token_id: tokenId,
      p_token_name: tokenName,
    });
    if (error) throw new Error(`shopping_sync_apply failed: ${error.message}`);
    return (data ?? {}) as Record<string, unknown>;
  },
};
