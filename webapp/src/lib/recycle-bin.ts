import { UNKNOWN_BIRTH_YEAR } from "@/lib/birthday";

/**
 * Shared definitions for the recycle bin.
 *
 * The set of tables here must stay in step with the lists in
 * `docker/migrations/056_soft_delete.sql` (the columns, the triggers, the
 * policies, and the names purge_deleted() accepts). A table with a trigger but
 * no entry here would collect deleted rows the bin never shows — the
 * silent-loss failure the bin exists to prevent — and an entry here without a
 * trigger would offer a restore for rows that are really gone.
 * `e2e/recycle-bin-tables.spec.ts` checks the lists agree.
 *
 * Two things 056's own header says are no longer so, and it is not edited to
 * say otherwise because the runner re-applies an edited migration and every
 * one after it. There is no "zzz" in its name any more: it is numbered, and
 * what matters is that it sorts after `049_row_level_security.sql`, whose
 * policies it amends. And 049 does not run on every boot: migrations apply
 * once (`docker/migrate.sh`), and if 049 is ever re-applied because it was
 * edited, 056 re-applies after it and amends the policies again.
 *
 * The service role bypasses those policies, so a server-side reader has to
 * leave the bin out itself; `e2e/recycle-bin-readers.spec.ts` holds every
 * one to that.
 */

/** Tables that soft-delete, and how to describe a row of each to a human. */
export const RECYCLABLE = {
  // `scope` is how a row reaches its family. Most carry family_id; meal plan
  // entries reach it through meal_plans and pocket-money goals through
  // pocket_money_accounts, which is why the listing cannot assume one column.
  birthdays: { labelKey: "birthdays", title: "name", subtitle: "date", scope: "family_id" },
  birthday_gift_ideas: { labelKey: "giftIdeas", title: "text", subtitle: null, scope: "family_id" },
  // notes has no title column, only content.
  notes: { labelKey: "notes", title: "content", subtitle: null, scope: "family_id" },
  todos: { labelKey: "todos", title: "title", subtitle: null, scope: "family_id" },
  subjects: { labelKey: "subjects", title: "name", subtitle: null, scope: "family_id" },
  meal_plan_entries: {
    labelKey: "mealPlan", title: "date", subtitle: "meal_type",
    scope: "meal_plan_id:meal_plans",
  },
  pocket_money_goals: {
    labelKey: "pocketMoneyGoals", title: "name", subtitle: null,
    scope: "account_id:pocket_money_accounts",
  },
  recipes: { labelKey: "recipes", title: "title", subtitle: "description", scope: "family_id" },
  people: { labelKey: "people", title: "name", subtitle: null, scope: "family_id" },
} as const;

export type RecyclableTable = keyof typeof RECYCLABLE;

export function isRecyclable(t: string): t is RecyclableTable {
  return Object.prototype.hasOwnProperty.call(RECYCLABLE, t);
}

export interface DeletedRow {
  table: RecyclableTable;
  id: string;
  title: string;
  subtitle: string | null;
  deleted_at: string;
}

/**
 * How the bin shows a deleted row: its title column (a note's body cut to
 * enough to recognise it, "—" when empty) and its subtitle column, if the
 * table has one. Shared by the Settings bin and the Integration API's.
 */
export function describeDeletedRow(table: RecyclableTable, row: Record<string, unknown>): DeletedRow {
  const cfg = RECYCLABLE[table];
  const raw = row[cfg.title];
  let subtitle = cfg.subtitle && row[cfg.subtitle] != null ? String(row[cfg.subtitle]).slice(0, 120) : null;
  // A birthday without a birth year is stored in UNKNOWN_BIRTH_YEAR; it is
  // shown the way the Integration API writes it, never as the year 2400.
  if (table === "birthdays" && subtitle?.startsWith(`${UNKNOWN_BIRTH_YEAR}-`)) subtitle = `--${subtitle.slice(5, 10)}`;
  return {
    table,
    id: String(row.id),
    title: raw == null || raw === "" ? "—" : String(raw).slice(0, 120),
    subtitle,
    deleted_at: String(row.deleted_at),
  };
}

/**
 * Takes a row back out of the bin, for an "Undo" right after a delete.
 *
 * A delete of a recyclable row is cancelled by the soft-delete trigger and the
 * row stays with `deleted_at` set, so the undo is a restore, not a re-insert:
 * inserting the old row again collides with itself on the primary key. Its
 * children (a recipe's ingredients, a birthday's gift ideas) were never
 * deleted — the trigger cancelled the cascade along with the delete — so they
 * come back with it.
 */
export async function restoreFromBin(
  familyId: string,
  table: RecyclableTable,
  id: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const r = await fetchImpl("/api/recycle-bin", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ family_id: familyId, table, id, action: "restore" }),
  });
  if (!r.ok) throw new Error(`restore ${table}: ${r.status}`);
}

/** Default retention. 0 means keep forever. */
export const DEFAULT_RETENTION_DAYS = 30;
export const RECYCLE_BIN_SETTING_KEY = "recycle_bin";

/**
 * `people` deletes cascade to schedules and pocket-money accounts, and those
 * cascades are cancelled along with the delete — so a restored person comes
 * back whole. The chore rotations they were taken out of take them back too,
 * at the place they stood (`docker/migrations/113_rotation_restore.sql`). Worth surfacing in the UI so restoring a person does not look
 * like it will leave their data behind.
 */
export const RESTORES_DEPENDENTS: RecyclableTable[] = ["people", "recipes", "birthdays"];
