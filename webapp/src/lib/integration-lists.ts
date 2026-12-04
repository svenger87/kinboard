/**
 * The two Tiedenwerk lists a Home Assistant to-do entity can drive.
 *
 * Shopping and tasks are the same idea to a user — a list of things with a
 * tick box — and two quite different tables underneath. Rather than let each
 * route learn both, the differences are declared once here and everything
 * else works from the description.
 *
 * The differences that matter:
 *
 *   - Different column names. `shopping_items.name` / `checked` versus
 *     `todos.title` / `completed`.
 *   - **Different delete semantics.** todos are soft-deleted — a BEFORE DELETE
 *     trigger stamps `deleted_at` and the row goes to the recycle bin.
 *     shopping_items are not: the shopping list deletes for real on a single
 *     tap, deliberately, because it has Undo in the UI. Deleting from Home
 *     Assistant must behave the same way as deleting in Tiedenwerk, so a task
 *     removed from HA is recoverable and a shopping item is not.
 *   - Only todos carry a due date.
 */

import { dayKeyIn, isRecurring, isTodoOpen } from "@/lib/todo-recurrence";
import { formatQuantity } from "@/lib/shopping-merge";
import { todayPerson } from "@/lib/todo-turns";
import { takePage } from "@/lib/integration-page";

export type ListId = "shopping" | "tasks";

export interface ListDef {
  table: string;
  /** Column holding the item's text. */
  titleColumn: string;
  /** Boolean column meaning "done". */
  doneColumn: string;
  /** Column holding the due date, if the list has one. */
  dueColumn: string | null;
  /** Whether rows are soft-deleted, which decides how a list is read. */
  softDeletes: boolean;
  /** Scope required to change this list. */
  writeScope: "shopping:write" | "tasks:write";
}

export const LISTS: Record<ListId, ListDef> = {
  shopping: {
    table: "shopping_items",
    titleColumn: "name",
    doneColumn: "checked",
    dueColumn: null,
    softDeletes: false,
    writeScope: "shopping:write",
  },
  tasks: {
    table: "todos",
    titleColumn: "title",
    doneColumn: "completed",
    dueColumn: "due_date",
    softDeletes: true,
    writeScope: "tasks:write",
  },
};

export function isListId(value: string): value is ListId {
  return value === "shopping" || value === "tasks";
}

/** The wire shape, deliberately close to Home Assistant's TodoItem. */
export interface ListItem {
  id: string;
  summary: string;
  status: "needs_action" | "completed";
  due: string | null;
  /** Shopping only: how much, as the list prints it ("2 Stück", "500 g"), or null. */
  amount?: string | null;
  /**
   * A task whose people take turns (#341): who, in order, and whose turn it
   * is today -- the open turn's, or the first turn's before the schedule
   * starts. Only on such a task, so every other item keeps its shape.
   */
  rotation_person_ids?: string[];
  today_person_id?: string | null;
  /** A repeating task whose done / not done is written down each due day. Only when true. */
  track_completion?: true;
}

/** The extra shopping columns an item's amount is read from. */
export const QUANTITY_COLUMNS = ["quantity", "unit"] as const;

/** The extra todo columns a recurring task's status is derived from. */
export const RECURRENCE_COLUMNS = [
  "recurrence", "last_completed", "created_at",
  // Taking turns and tracking (#341): a scheduled task is done while its open day is.
  "last_completed_day", "rotation_person_ids", "track_completion", "schedule_start_day", "carry_day",
  "schedule_anchor_day", "rotation_offset", "person_id",
] as const;

/**
 * Map a database row to the wire shape.
 *
 * `checked` is nullable on shopping_items with a default of false, so "done"
 * is `=== true` rather than truthiness — a null must read as needing action,
 * not as an unknown third state.
 *
 * A recurring task is never `completed` in the table — ticking it writes
 * `last_completed` and it comes round again (lib/todo-recurrence.ts). Its
 * status is therefore derived, the way the task list derives it: done until
 * it is due again, judged by `today` in the family's time zone (`at`).
 */
export function toListItem(
  def: ListDef,
  row: Record<string, unknown>,
  at: { now: Date; timeZone: string | null } = { now: new Date(), timeZone: null },
): ListItem {
  const task = {
    completed: row[def.doneColumn] === true,
    recurrence: (row.recurrence as string | null | undefined) ?? null,
    last_completed: (row.last_completed as string | null | undefined) ?? null,
    created_at: (row.created_at as string | null | undefined) ?? null,
    // A monthly task keeps its due date's day of the month.
    due_date: def.table === "todos" ? ((row.due_date as string | null | undefined) ?? null) : null,
    last_completed_day: (row.last_completed_day as string | null | undefined) ?? null,
    rotation_person_ids: (row.rotation_person_ids as string[] | null | undefined) ?? null,
    track_completion: row.track_completion === true,
    schedule_start_day: (row.schedule_start_day as string | null | undefined) ?? null,
    carry_day: (row.carry_day as string | null | undefined) ?? null,
    schedule_anchor_day: (row.schedule_anchor_day as string | null | undefined) ?? null,
    rotation_offset: (row.rotation_offset as number | null | undefined) ?? 0,
  };
  const done = def.table === "todos" && isRecurring(task)
    ? !isTodoOpen(task, at.now, at.timeZone)
    : task.completed;
  const item: ListItem = {
    id: String(row.id),
    summary: String(row[def.titleColumn] ?? ""),
    status: done ? "completed" : "needs_action",
    due: def.dueColumn ? ((row[def.dueColumn] as string | null) ?? null) : null,
  };
  if (def.table === "shopping_items") {
    const quantity = row.quantity === null || row.quantity === undefined ? null : Number(row.quantity);
    item.amount = formatQuantity({ quantity: Number.isFinite(quantity) ? quantity : null, unit: (row.unit as string | null | undefined) ?? null });
  }
  if (def.table !== "todos") return item;
  if (task.rotation_person_ids && task.rotation_person_ids.length > 0) {
    item.rotation_person_ids = task.rotation_person_ids;
    item.today_person_id = todayPerson(
      { ...task, person_id: (row.person_id as string | null | undefined) ?? null },
      dayKeyIn(at.now, at.timeZone),
    );
  }
  if (task.track_completion) item.track_completion = true;
  return item;
}

/** The most items one GET /lists/{list} returns. */
export const MAX_ITEMS = 500;

/**
 * The rows of a list, open items first, newest first within each group, at
 * most `max` of them, and whether more exist.
 *
 * Without an order the database hands back whichever 500 rows it likes, and
 * ticked items are never cleared on their own — a family past 500 rows lost
 * open tasks from Home Assistant and from `list_tasks` at random. Ordering
 * by the done column first means the cap only ever cuts the oldest ticked
 * items, and open ones are dropped only if there are more than `max` open
 * items, which `has_more` then says.
 *
 * A repeating task's done column stays false (it is done until due again,
 * which toListItem derives), so it always sorts with the open items. A null
 * `checked` is unticked, hence nulls first. Newest first is the order the
 * task and shopping pages use; `id` breaks ties so the cut is stable.
 */
export async function readListRows(
  scoped: any,
  def: ListDef,
  max = MAX_ITEMS,
): Promise<{ rows: Record<string, unknown>[]; has_more: boolean }> {
  // `scoped` is the caller's own query on the list's table, already filtered
  // to its family: the table and the family filter stay in the route, where
  // the family-scope and outward-columns guards read them.
  let query = scoped;
  // Only one of the two tables has a recycle bin; asking the other for
  // deleted_at would be an error, not an empty filter.
  if (def.softDeletes) query = query.is("deleted_at", null);
  const { data, error } = await query
    .order(def.doneColumn, { ascending: true, nullsFirst: true })
    .order("created_at", { ascending: false })
    .order("id", { ascending: true })
    .limit(max + 1);
  if (error) throw error;
  return takePage((data ?? []) as Record<string, unknown>[], max);
}

/** Trim, reject empty, and bound — free text on its way to a database column. */
export function itemSummary(value: unknown, max = 300): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t.length === 0 || t.length > max ? null : t;
}

/**
 * A due date, as a plain calendar day.
 *
 * Home Assistant sends either a date or a datetime depending on whether the
 * user set a time. Tiedenwerk's column is a date, so a datetime is truncated
 * rather than rejected: losing the time is what the schema means, whereas
 * refusing the item would lose the whole task.
 */
export function itemDue(value: unknown): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null || value === "") return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false };
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
  return m ? { ok: true, value: m[1] } : { ok: false };
}
