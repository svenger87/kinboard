/**
 * Pocket-money entries through the Integration API: reading the children's
 * transactions, booking one directly, and reversing one — the hand-made
 * token's counterpart to the booking requests in
 * lib/integration-pocket-money.ts.
 *
 * The two write paths serve different callers. A booking *request* (POST
 * /pocket-money/bookings, `pocket_money:write`) is how an assistant asks:
 * nothing is booked until a family member allows it with the settings PIN.
 * Booking and reversing directly need `pocket_money:manage`, which only a
 * token the family made by hand in Settings → Integrations can carry (never
 * an assistant's, lib/integration-auth.ts): an app of the family's own that
 * keeps a ledger, with each entry on its own date.
 *
 * An entry's date is its `entry_date` on the wire and `created_at` in the
 * table — the table has no second date column, and the board reads the
 * timeline from `created_at`. A dated entry is stamped at noon on its date
 * in the family's time zone: noon belongs to its day however the reader's
 * clock is set, and is never inside a DST gap. Reading derives `entry_date`
 * back from `created_at` in the same zone. Dates run from 2000-01-01 to the
 * family's today.
 *
 * Booking is `book_pocket_money_dated()` and reversing
 * `reverse_pocket_money_transaction()` (migrations/107_integration_sync.sql):
 * each one call, one transaction, moving the balance by a delta under the
 * account's row lock and never below zero. A reversal is refused for
 * anything a parent could not have booked by hand — interest, allowance,
 * an adjustment, a withdrawal for a goal or an approved request — and for
 * an entry a ledger sync owns.
 *
 * The functions take their I/O as dependencies so every refusal — and
 * "nothing was written" — is tested against fakes
 * (e2e/integration-pocket-money-transactions.spec.ts); the live ones are
 * below them, and integration-sync-db.spec.ts tests the SQL.
 */

import { createAdminClient } from "@/lib/db/server";
import { UUID, stripInvisible } from "@/lib/home/action-requests";
import { amountToCents, type TransactionType } from "@/lib/pocket-money/booking";
import { lookupChild, type ChildLookup } from "@/lib/pocket-money/children";
import { familyDateKey, familyTimeZone } from "@/lib/family-time";
import { zonedWallTimeToUtc } from "@/lib/integration-event-input";

const db = () => createAdminClient() as any;

// ── the wire shape ───────────────────────────────────────────────────────────

/** A transaction note is a household scribble, not a document — the ledger sync's cap. */
export const TRANSACTION_NOTE_MAX = 1000;
/** 999,999.99 — a sanity bound, the ledger sync's; the 500 cap is a property
 *  of the human-confirmation flow, not of money itself. */
export const TRANSACTION_MAX_AMOUNT_CENTS = 99_999_999;
/** No entry before this, and none after the family's today. */
export const EARLIEST_ENTRY_DATE = "2000-01-01";

export interface PocketMoneyTransactionView {
  id: string;
  person_id: string;
  account_id: string;
  /** Signed, in currency units: money in is positive, a withdrawal negative. */
  amount: number;
  type: string;
  /** The day the entry belongs to, in the family's time zone. */
  entry_date: string;
  note: string | null;
  created_at: string;
}

interface TransactionRow {
  id: string;
  accountId: string;
  personId: string;
  amountCents: number;
  type: string;
  note: string | null;
  createdAt: string;
}

function viewOf(row: TransactionRow, timeZone: string): PocketMoneyTransactionView {
  return {
    id: row.id,
    person_id: row.personId,
    account_id: row.accountId,
    amount: row.amountCents / 100,
    type: row.type,
    entry_date: familyDateKey(new Date(row.createdAt), timeZone),
    note: row.note,
    created_at: row.createdAt,
  };
}

const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(value: string): boolean {
  if (!DATE_SHAPE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function dayNumber(dateKey: string): number {
  return Date.parse(`${dateKey}T00:00:00Z`) / 86_400_000;
}

/**
 * When a dated entry sits on the timeline: noon on its date in the family's
 * zone. `zonedWallTimeToUtc` is the calendar's own helper for turning a
 * wall-clock time in a zone into an instant.
 */
export function entryDateCreatedAt(entryDate: string, timeZone: string): string {
  return zonedWallTimeToUtc(dayNumber(entryDate), 12 * 3_600_000, timeZone).toISOString();
}

// ── the store ────────────────────────────────────────────────────────────────

export interface TransactionListQuery {
  accounts: { accountId: string; personId: string }[];
  /** Inclusive lower bound on `created_at`, or null for no bound. */
  fromIso: string | null;
  /** Exclusive upper bound on `created_at`, or null for no bound. */
  toIso: string | null;
  limit: number;
  offset: number;
}

export interface PocketMoneyTransactionDeps {
  lookupChild: (familyId: string, personId: string) => Promise<ChildLookup>;
  familyTimeZone: (familyId: string) => Promise<string>;
  /** The family's pocket-money accounts with their owners, oldest first. */
  familyAccounts: (familyId: string) => Promise<{ accountId: string; personId: string }[]>;
  /** One page of the family's transactions, newest first, and whether more follow. */
  listTransactions: (query: TransactionListQuery) => Promise<{ rows: TransactionRow[]; hasMore: boolean }>;
  /**
   * `book_pocket_money_dated()`: the balance and the row, on its date,
   * together or neither. `createdAt` null books it now.
   */
  bookDated: (input: {
    familyId: string; accountId: string; amountCents: number; type: TransactionType;
    note: string | null; createdAt: string | null;
  }) => Promise<DatedBooking>;
  /** `reverse_pocket_money_transaction(…, manual_only => true)`. */
  reverse: (familyId: string, txId: string) => Promise<Reversal>;
  /** The family's today, `YYYY-MM-DD`, in its zone. */
  today?: (timeZone: string) => string;
}

export type DatedBooking =
  | { ok: true; transaction: Record<string, unknown>; balanceCents: number }
  | { ok: false; error: "insufficient_funds" | "not_found" };

export type Reversal =
  | { ok: true; balanceCents: number; transaction: Record<string, unknown> }
  | { ok: false; error: "not_found" | "not_reversible" | "ledger_sync" | "insufficient_funds" };

export interface TransactionResult {
  status: number;
  body: Record<string, unknown>;
}

const fail = (status: number, code: string, error: string, extra: Record<string, unknown> = {}): TransactionResult =>
  ({ status, body: { error, code, ...extra } });

// ── reading ──────────────────────────────────────────────────────────────────

export interface ListTransactionsInput {
  familyId: string;
  personId?: string;
  from?: string;
  to?: string;
  limit?: string;
  offset?: string;
}

const LIST_DEFAULT_LIMIT = 100;
const LIST_MAX_LIMIT = 500;

/** A query-string count: unreadable means the default, out-of-range is clamped. */
function pageCount(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, 0), max);
}

/**
 * The family's entries, newest first: every child's account, or one child's
 * with `person_id`. `from`/`to` bound the entry dates (both inclusive);
 * `limit`/`offset` page through, and `has_more` says whether another page
 * follows. A `person_id` naming nobody with an account here is a filter
 * that matches nothing, not an error — it is a filter, not an address.
 */
export async function listPocketMoneyTransactions(
  input: ListTransactionsInput,
  deps: PocketMoneyTransactionDeps,
): Promise<TransactionResult> {
  if (input.personId !== undefined && !UUID.test(input.personId)) {
    return fail(400, "invalid_request", "person_id must be the id of a child (GET /pocket-money)");
  }
  if (input.from !== undefined && !isRealDate(input.from)) {
    return fail(400, "invalid_request", "from must be a real date as YYYY-MM-DD");
  }
  if (input.to !== undefined && !isRealDate(input.to)) {
    return fail(400, "invalid_request", "to must be a real date as YYYY-MM-DD");
  }
  if (input.from !== undefined && input.to !== undefined && input.from > input.to) {
    return fail(400, "invalid_request", "from must not be after to");
  }
  const limit = Math.max(pageCount(input.limit, LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT), 1);
  const offset = pageCount(input.offset, 0, Number.MAX_SAFE_INTEGER);

  const timeZone = await deps.familyTimeZone(input.familyId);
  let accounts = await deps.familyAccounts(input.familyId);
  if (input.personId !== undefined) {
    accounts = accounts.filter((a) => a.personId === input.personId);
  }
  if (accounts.length === 0) {
    return { status: 200, body: { transactions: [], has_more: false } };
  }
  const { rows, hasMore } = await deps.listTransactions({
    accounts,
    fromIso: input.from !== undefined ? zonedWallTimeToUtc(dayNumber(input.from), 0, timeZone).toISOString() : null,
    toIso: input.to !== undefined ? zonedWallTimeToUtc(dayNumber(input.to) + 1, 0, timeZone).toISOString() : null,
    limit,
    offset,
  });
  return {
    status: 200,
    body: { transactions: rows.map((row) => viewOf(row, timeZone)), has_more: hasMore },
  };
}

// ── booking one directly ─────────────────────────────────────────────────────

export interface ParsedTransactionBody {
  personId: string;
  amountCents: number;
  type: "deposit" | "withdrawal";
  note: string | null;
  entryDate: string | null;
}

/** The body, checked: what a direct entry is, or the 400 that says what is wrong. */
export function parseTransactionBody(body: unknown):
  | { ok: true; value: ParsedTransactionBody }
  | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "A JSON object body is required" };
  const b = body as Record<string, unknown>;
  if (typeof b.person_id !== "string" || !UUID.test(b.person_id)) {
    return { ok: false, error: "person_id must be the id of a child (GET /pocket-money)" };
  }
  const amountCents = amountToCents(b.amount, TRANSACTION_MAX_AMOUNT_CENTS);
  if (amountCents === null) {
    return { ok: false, error: `amount must be a number from 0.01 to ${TRANSACTION_MAX_AMOUNT_CENTS / 100} in the account's currency, with at most two decimals` };
  }
  if (b.type !== "deposit" && b.type !== "withdrawal") return { ok: false, error: "type must be deposit or withdrawal" };
  let note: string | null = null;
  if (b.note !== undefined && b.note !== null) {
    if (typeof b.note !== "string") return { ok: false, error: "note must be a string" };
    const trimmed = stripInvisible(b.note).trim();
    if (trimmed.length > TRANSACTION_NOTE_MAX) return { ok: false, error: `note must be at most ${TRANSACTION_NOTE_MAX} characters` };
    note = trimmed.length > 0 ? trimmed : null;
  }
  let entryDate: string | null = null;
  if (b.entry_date !== undefined && b.entry_date !== null) {
    if (typeof b.entry_date !== "string" || !isRealDate(b.entry_date)) {
      return { ok: false, error: "entry_date must be a real date as YYYY-MM-DD" };
    }
    entryDate = b.entry_date;
  }
  return { ok: true, value: { personId: b.person_id, amountCents, type: b.type, note, entryDate } };
}

/**
 * Book one entry, on its own day. The refusals are the booking request's —
 * the same child, account and balance checks, answered before anything is
 * written — and the booking itself is the product's one booking call, so a
 * withdrawal races exactly as safely here as anywhere else. Only the date
 * is this endpoint's own work (see the file header).
 */
export async function createPocketMoneyTransaction(
  input: { familyId: string; body: unknown },
  deps: PocketMoneyTransactionDeps,
  /** Called just before the booking is sent: from then on a throw keeps the idempotency key. */
  markExecuting: () => void = () => {},
): Promise<TransactionResult> {
  const parsed = parseTransactionBody(input.body);
  if (!parsed.ok) return fail(400, "invalid_request", parsed.error);
  const { personId, amountCents, type, note, entryDate } = parsed.value;

  const timeZone = await deps.familyTimeZone(input.familyId);
  const today = (deps.today ?? ((tz: string) => familyDateKey(new Date(), tz)))(timeZone);
  if (entryDate !== null) {
    if (entryDate < EARLIEST_ENTRY_DATE || entryDate > today) {
      return fail(400, "invalid_request", `entry_date must be between ${EARLIEST_ENTRY_DATE} and today (${today})`);
    }
  }

  const child = await deps.lookupChild(input.familyId, personId);
  if (child.status === "no_person") {
    return fail(404, "not_found", "No such person in this family", { reason: "no_person" });
  }
  if (child.status === "not_a_child") {
    return fail(400, "invalid_request", "Pocket money is only for children; this person is not marked as a child", { reason: "not_a_child" });
  }
  if (child.status === "no_account") {
    return fail(404, "not_found", "This child has no pocket money account", { reason: "no_account" });
  }
  // Said now rather than after the booking ran; the booking checks again,
  // atomically, as it writes.
  if (type === "withdrawal" && amountCents > child.account.balanceCents) {
    return fail(400, "invalid_request", "That is more than this child has; nothing was booked", { reason: "insufficient_funds" });
  }

  const signed = type === "deposit" ? amountCents : -amountCents;
  const nativeType: TransactionType = type === "deposit" ? "manual_deposit" : "withdrawal";
  markExecuting();
  const booked = await deps.bookDated({
    familyId: input.familyId,
    accountId: child.account.id,
    amountCents: signed,
    type: nativeType,
    note,
    // On its own day: noon of that day in the family's zone. Without a
    // date, or dated today, the entry keeps the real instant.
    createdAt: entryDate !== null && entryDate !== today
      ? entryDateCreatedAt(entryDate, timeZone)
      : null,
  });
  if (!booked.ok) {
    if (booked.error === "insufficient_funds") {
      return fail(400, "invalid_request", "That is more than this child has; nothing was booked", { reason: "insufficient_funds" });
    }
    return fail(404, "not_found", "This child has no pocket money account", { reason: "no_account" });
  }

  const stored = booked.transaction;
  const row: TransactionRow = {
    id: String(stored.id),
    accountId: child.account.id,
    personId,
    amountCents: typeof stored.amount_cents === "number" ? stored.amount_cents : signed,
    type: typeof stored.type === "string" ? stored.type : nativeType,
    note: typeof stored.note === "string" ? stored.note : note,
    createdAt: String(stored.created_at),
  };
  return {
    status: 201,
    body: { transaction: viewOf(row, timeZone), balance: booked.balanceCents / 100 },
  };
}

// ── reversing one ────────────────────────────────────────────────────────────

/**
 * Reverse one entry: the row goes, and the balance (and lifetime savings,
 * by what the booking added) moves back by exactly its amount, in one SQL
 * call, never below zero. Only entries a parent could have booked by hand:
 * a deposit or a withdrawal that is not a goal's or an approved request's.
 * An id that is not a transaction of this family is a 404, as everywhere in
 * this API: existence never leaks across families.
 */
export async function deletePocketMoneyTransaction(
  input: { familyId: string; txId: string },
  deps: PocketMoneyTransactionDeps,
): Promise<TransactionResult> {
  if (!UUID.test(input.txId)) {
    return fail(404, "not_found", "No such transaction in this family");
  }
  const reversed = await deps.reverse(input.familyId, input.txId);
  if (reversed.ok) {
    return { status: 200, body: { ok: true, id: input.txId, balance: reversed.balanceCents / 100 } };
  }
  switch (reversed.error) {
    case "not_found":
      return fail(404, "not_found", "No such transaction in this family");
    case "not_reversible":
      return fail(409, "conflict",
        "Only a deposit or withdrawal booked by hand can be removed; interest, the allowance, adjustments and approved requests stay. Nothing was changed",
        { reason: "not_reversible" });
    case "ledger_sync":
      return fail(409, "conflict",
        "This entry belongs to a ledger kept in step by ledger-sync; remove it there. Nothing was changed",
        { reason: "ledger_sync" });
    case "insufficient_funds":
      return fail(409, "conflict",
        "The money from this entry has already been spent; removing it would take the balance below zero. Nothing was changed",
        { reason: "insufficient_funds" });
  }
}

// ── the live store ───────────────────────────────────────────────────────────

function must<T>(result: { data: T; error: { message: string } | null }, what: string): T {
  if (result.error) throw new Error(`Failed to ${what}: ${result.error.message}`);
  return result.data;
}

interface StoredRow {
  id: string; account_id: string; amount_cents: number; type: string; note: string | null; created_at: string;
}

export const livePocketMoneyTransactionDeps: PocketMoneyTransactionDeps = {
  lookupChild,
  familyTimeZone: (familyId) => familyTimeZone(familyId),
  async familyAccounts(familyId) {
    const rows = must(
      await db().from("pocket_money_accounts")
        .select("id, person_id, people!inner(deleted_at)")
        .eq("family_id", familyId)
        // A child in the recycle bin is not listed, nor is their money.
        .is("people.deleted_at", null)
        .order("created_at", { ascending: true }),
      "read the family's accounts",
    ) as { id: string; person_id: string }[];
    return rows.map((r) => ({ accountId: r.id, personId: r.person_id }));
  },
  async listTransactions(query) {
    const personByAccount = new Map(query.accounts.map((a) => [a.accountId, a.personId]));
    let q = db().from("pocket_money_transactions")
      .select("id, account_id, amount_cents, type, note, created_at")
      .in("account_id", query.accounts.map((a) => a.accountId));
    if (query.fromIso !== null) q = q.gte("created_at", query.fromIso);
    if (query.toIso !== null) q = q.lt("created_at", query.toIso);
    const rows = must(
      await q
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(query.offset, query.offset + query.limit),
      "read the family's transactions",
    ) as StoredRow[];
    // One row past the page is how has_more is known.
    const hasMore = rows.length > query.limit;
    return {
      hasMore,
      rows: rows.slice(0, query.limit).map((r) => ({
        id: r.id,
        accountId: r.account_id,
        personId: personByAccount.get(r.account_id) as string,
        amountCents: r.amount_cents,
        type: r.type,
        note: r.note,
        createdAt: r.created_at,
      })),
    };
  },
  async bookDated(input) {
    const { data, error } = await db().rpc("book_pocket_money_dated", {
      p_family_id: input.familyId,
      p_account_id: input.accountId,
      p_amount_cents: input.amountCents,
      p_type: input.type,
      p_note: input.note,
      p_created_at: input.createdAt,
    });
    if (error) throw new Error(`Failed to book the entry: ${error.message}`);
    const answer = (data ?? {}) as { ok?: unknown; error?: unknown; transaction?: unknown; balance_cents?: unknown };
    if (answer.ok === true && typeof answer.balance_cents === "number" && answer.transaction && typeof answer.transaction === "object") {
      return { ok: true, transaction: answer.transaction as Record<string, unknown>, balanceCents: answer.balance_cents };
    }
    if (answer.error === "insufficient_funds" || answer.error === "not_found") return { ok: false, error: answer.error };
    throw new Error("unexpected answer from book_pocket_money_dated");
  },
  async reverse(familyId, txId) {
    const { data, error } = await db().rpc("reverse_pocket_money_transaction", {
      p_family_id: familyId, p_transaction_id: txId, p_manual_only: true,
    });
    if (error) throw new Error(`Failed to reverse the entry: ${error.message}`);
    const answer = (data ?? {}) as { ok?: unknown; error?: unknown; transaction?: unknown; balance_cents?: unknown };
    if (answer.ok === true && typeof answer.balance_cents === "number") {
      return { ok: true, balanceCents: answer.balance_cents, transaction: (answer.transaction ?? {}) as Record<string, unknown> };
    }
    if (answer.error === "not_found" || answer.error === "not_reversible" || answer.error === "ledger_sync" || answer.error === "insufficient_funds") {
      return { ok: false, error: answer.error };
    }
    throw new Error("unexpected answer from reverse_pocket_money_transaction");
  },
};
