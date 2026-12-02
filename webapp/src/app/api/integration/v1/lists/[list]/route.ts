import { NextRequest, NextResponse } from "next/server";
import { withIntegrationAuth } from "@/lib/integration-route";
import { createAdminClient } from "@/lib/db/server";
import { logApiError } from "@/lib/api-error";
import { familyTimeZone } from "@/lib/family-time";
import {
  LISTS,
  QUANTITY_COLUMNS,
  RECURRENCE_COLUMNS,
  isListId,
  itemDue,
  itemSummary,
  toListItem,
  type ListItem,
} from "@/lib/integration-lists";
import {
  findStoredResult,
  fingerprintRequest,
  storeResult,
  validateIdempotencyKey,
} from "@/lib/integration-idempotency";
import { addShoppingItemFromText } from "@/lib/shopping-enrich";
import { parseQuantityText, type Quantity } from "@/lib/shopping-merge";
import { createListTask } from "@/lib/integration-tasks";
import { liveShoppingSyncDeps, reconcileShoppingList } from "@/lib/integration-shopping-sync";
import { destructiveLimitResponse } from "@/lib/integration-limits";

export const dynamic = "force-dynamic";

/** Enough for a household's list; beyond this something is wrong, not busy. */
export const MAX_ITEMS = 500;

/**
 * GET/POST /api/integration/v1/lists/{list}
 *
 * The shopping list and the task list as things a client can read and add to.
 * Tiedenwerk already exposed counts; a count is not a list, and Home Assistant
 * has a native to-do entity that wants the items themselves.
 *
 * Reading needs family:read. Writing needs the list's own scope, so a token
 * that may add shopping items still cannot create tasks — the same separation
 * the services enforce.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ list: string }> },
) {
  const { list } = await params;
  return withIntegrationAuth(request, "family:read", async (context) => {
    if (!isListId(list)) {
      return NextResponse.json({ error: `unknown list \`${list}\``, code: "not_found" }, { status: 404 });
    }
    const def = LISTS[list];
    const supabase = createAdminClient();

    const columns = ["id", def.titleColumn, def.doneColumn, def.dueColumn, ...(list === "tasks" ? RECURRENCE_COLUMNS : QUANTITY_COLUMNS)]
      .filter(Boolean)
      .join(", ");

    let query = (supabase as any)
      .from(def.table)
      .select(columns)
      .eq("family_id", context.familyId)
      .limit(MAX_ITEMS);

    // Only one of the two tables has a recycle bin; asking the other for
    // deleted_at would be an error, not an empty filter.
    if (def.softDeletes) query = query.is("deleted_at", null);

    const { data, error } = await query;
    if (error) {
      await logApiError(`integration/lists/${list}`, error);
      return NextResponse.json({ error: "Could not read the list", code: "internal_error" }, { status: 500 });
    }

    // A recurring task's status depends on what "today" is for the family.
    const at = { now: new Date(), timeZone: list === "tasks" ? await familyTimeZone(context.familyId) : null };
    const items: ListItem[] = ((data ?? []) as Record<string, unknown>[]).map((r) => toListItem(def, r, at));
    return NextResponse.json({ list, items });
  });
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ list: string }> },
) {
  const { list } = await params;
  // An unknown list still authenticates first, so an anonymous caller cannot
  // discover which lists exist.
  const scope = isListId(list) ? LISTS[list].writeScope : "family:read";

  return withIntegrationAuth(request, scope, async (context) => {
    if (!isListId(list)) {
      return NextResponse.json({ error: `unknown list \`${list}\``, code: "not_found" }, { status: 404 });
    }

    // Required on create, as everywhere else that makes a row: a retried
    // "add milk" must not add milk twice.
    const key = validateIdempotencyKey(request.headers.get("idempotency-key"));
    if (!key.ok) {
      return NextResponse.json(
        { error: "an Idempotency-Key header is required when creating an item", code: "invalid_request" },
        { status: 400 },
      );
    }

    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await request.json();
      body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      body = {};
    }

    const summary = itemSummary(body.summary);
    if (!summary) {
      return NextResponse.json({ error: "`summary` is required", code: "invalid_request" }, { status: 400 });
    }
    const due = itemDue(body.due);
    if (!due.ok) {
      return NextResponse.json({ error: "`due` must start with YYYY-MM-DD", code: "invalid_request" }, { status: 400 });
    }

    // Shopping only: how much, as free text ("2", "500 g", "1 Packung").
    let quantity: Quantity | null = null;
    if (list === "shopping" && body.quantity !== undefined && body.quantity !== null && body.quantity !== "") {
      const parsed = parseQuantityText(body.quantity);
      if (!parsed.ok) {
        return NextResponse.json({ error: parsed.error, code: "invalid_request" }, { status: 400 });
      }
      quantity = parsed.value;
    }

    const requestHash = fingerprintRequest(`lists/${list}`, body);
    const previous = await findStoredResult(context.familyId, key.key);
    if (previous) {
      if (previous.request_hash !== requestHash) {
        return NextResponse.json(
          { error: "this Idempotency-Key was already used with different arguments", code: "conflict" },
          { status: 409 },
        );
      }
      return NextResponse.json(previous.response, {
        status: previous.status,
        headers: { "idempotent-replay": "true" },
      });
    }

    try {
      // A shopping item gets what the shopping page gives a typed one:
      // quantity and unit parsed out, a category, a catalogue picture and,
      // with two-way sync on, a copy on Bring!. The stored name is the parsed
      // one ("2 kg Bananen" is stored as "Bananen", 2 kg), and the answer
      // reports what was stored. An explicit `quantity` wins over one in the
      // text.
      //
      // When the same thing is already on the list, unticked, it is merged
      // into that item — quantities added up where they can be — and the
      // answer is 200 with `merged: true` and the item as it now stands, so
      // an assistant can say "milk was already on the list, now 2".
      if (list === "shopping") {
        const out = await addShoppingItemFromText(context.familyId, { text: summary, quantity });
        const status = out.merged ? 200 : 201;
        const response = {
          id: out.item.id,
          summary: out.item.name,
          status: "needs_action",
          due: due.value,
          merged: out.merged,
          item: out.item,
        };
        await storeResult({
          familyId: context.familyId,
          key: key.key,
          service: `lists/${list}`,
          requestHash,
          status,
          response,
        });
        return NextResponse.json(response, { status });
      }

      // A task may also carry an assignee (checked against this family),
      // repetition, priority, icon and points (lib/integration-tasks.ts).
      // A refusal there is a 400 and, like every 400, is not remembered
      // against the key.
      const result = await createListTask(createAdminClient({ actor: "integration" }), context.familyId, body);
      if (result.status < 400) {
        await storeResult({
          familyId: context.familyId,
          key: key.key,
          service: `lists/${list}`,
          requestHash,
          status: result.status,
          response: result.response,
        });
      }
      return NextResponse.json(result.response, { status: result.status });
    } catch (err) {
      await logApiError(`integration/lists/${list}/create`, err);
      return NextResponse.json({ error: "Could not add the item", code: "internal_error" }, { status: 500 });
    }
  });
}

/**
 * PUT /api/integration/v1/lists/shopping
 * `{ items: [{ id?, name, checked }], source?, dry_run?, allow_mass_delete?,
 * adopt? }` — an outside app's full shopping list, in its order.
 *
 * The board's list is shared, so the push manages only the items it added
 * (or adopted when asked): it adds, renames, ticks and removes those, and
 * never an item a person, Bring! or another integration put there
 * (lib/integration-shopping-sync.ts, migration 107). A push that would
 * remove many of its own items at once is refused unless confirmed;
 * `dry_run` reports without writing.
 *
 * Shopping only, and no Idempotency-Key: the push asserts a state, so a
 * repeat changes nothing and answers with zero counts.
 *
 * Answers 200 `{ adopted, inserted, updated, deleted, unchanged, owned,
 * total, source, dry_run }`, 409 when the guard refuses.
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ list: string }> },
) {
  const { list } = await params;
  const scope = isListId(list) ? LISTS[list].writeScope : "family:read";

  return withIntegrationAuth(request, scope, async (context) => {
    if (!isListId(list) || list !== "shopping") {
      return NextResponse.json(
        { error: "only the shopping list can be replaced wholesale", code: "not_found" },
        { status: 404 },
      );
    }
    const limited = destructiveLimitResponse(context);
    if (limited) return limited;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      body = null;
    }
    try {
      const result = await reconcileShoppingList(
        { familyId: context.familyId, tokenId: context.tokenId, tokenName: context.name, body },
        liveShoppingSyncDeps,
      );
      return NextResponse.json(result.body, { status: result.status });
    } catch (err) {
      await logApiError("integration/lists/shopping/sync", err);
      return NextResponse.json({ error: "Could not reconcile the shopping list; nothing was changed", code: "internal_error" }, { status: 500 });
    }
  });
}
