/**
 * Pocket-money entries through the Integration API: reading the children's
 * transactions, booking one directly, and removing one — the trusted-token
 * counterpart to the booking requests in lib/integration-pocket-money.ts.
 *
 * The two write paths exist because they serve different callers. A booking
 * *request* (POST /pocket-money/bookings, RFC-012 §3) is how an assistant
 * that the family does not fully control asks: nothing is booked until a
 * family member allows it with the settings PIN. An integration token is
 * the opposite arrangement — the family minted it, named it, scoped it and
 * can revoke it in Settings — so a token holding `pocket_money:write` books
 * at once, the way the family's own apps (the Allowance Ledger) need to:
 * with the entry's own date, not the date the sync happened to run.
 *
 * An entry's date is its `entry_date` on the wire and `created_at` in the
 * table — the transactions table has no second date column, and the board
 * reads the timeline from `created_at`. A dated entry is stamped at noon on
 * its date in the family's time zone (the ledger sync's precedent, with the
 * family's zone in place of a hardcoded one): noon belongs to its day
 * however the reader's clock is set, and is never inside a DST gap or fold.
 * Reading derives `entry_date` back from `created_at` in the same zone, so
 * a date written is the date read.
 *
 * Booking goes through `book_pocket_money()` — the one call every balance
 * change in the product goes through, which moves the balance and inserts
 * the row together or not at all. It stamps `created_at` itself and takes
 * no date, so a backdated entry is booked first and then moved onto its day
 * with a plain update of the row just created. Removing an entry has no
 * booking counterpart: the row is deleted and the account's totals are set
 * back by exactly what the row contributed — the balance by its amount, and
 * `lifetime_saved_cents` by the same rule the booking applies when money
 * comes in (a positive amount that is not an `adjustment`) — the
 * read-then-set the ledger sync already uses when it asserts a balance.
 *
 * The functions take their I/O as dependencies so every refusal — and
 * "nothing was written" — is tested against fakes
 * (e2e/integration-pocket-money-transactions.spec.ts); the live ones are
 * below them.
 */

import { createAdminClient } from "@/lib/db/server";
import { UUID, stripInvisible } from "@/lib/home/action-requests";
import { amountToCents, type BookingInput, type BookingResult, type TransactionType } from "@/lib/pocket-money/booking";
import { liveBookPocketMoney, lookupChild, type ChildLookup } from "@/lib/pocket-money/children";
import { familyDateKey, familyTimeZone } from "@/lib/family-time";
import { zonedWallTimeToUtc } from "@/lib/integration-event-input";

const db = () => createAdminClient() as any;

// ── the wire shape ───────────────────────────────────────────────────────────

/** A transaction note is a household scribble, not a document — the ledger sync's cap. */
export const TRANSACTION_NOTE_MAX = 1000;
/** $999,999.99 — a sanity bound, the ledger sync's; the 500 cap is a property
 *  of the human-confirmation flow, not of money itself. */
export const TRANSACTION_MAX_AMOUNT_CENTS = 99_999_999;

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
  /** `book_pocket_money()`: the balance and the row, together, or neither. */
  book: (input: BookingInput) => Promise<BookingResult>;
  /** Move a just-booked row onto its entry date (the booking stamps "now" itself). */
  retimeTransaction: (txId: string, createdAt: string) => Promise<void>;
  /** A transaction of the family, with its account's totals, or null. */
  findTransaction: (familyId: string, txId: string) => Promise<{ row: TransactionRow; balanceCents: number; lifetimeSavedCents: number } | null>;
  deleteTransaction: (txId: string) => Promise<void>;
  /** The account's totals, set absolutely — how a delete gives the money back. */
  setAccountTotals: (accountId: string, balanceCents: number, lifetimeSavedCents: number) => Promise<void>;
}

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
): Promise<TransactionResult> {
  const parsed = parseTransactionBody(input.body);
  if (!parsed.ok) return fail(400, "invalid_request", parsed.error);
  const { personId, amountCents, type, note, entryDate } = parsed.value;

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
  const booked = await deps.book({
    familyId: input.familyId,
    accountId: child.account.id,
    amountCents: signed,
    type: nativeType,
    note,
  });
  if (!booked.ok) {
    if (booked.error === "insufficient_funds") {
      return fail(400, "invalid_request", "That is more than this child has; nothing was booked", { reason: "insufficient_funds" });
    }
    if (booked.error === "not_found") {
      return fail(404, "not_found", "This child has no pocket money account", { reason: "no_account" });
    }
    throw new Error(`Failed to book the entry: ${booked.message}`);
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
  const timeZone = await deps.familyTimeZone(input.familyId);
  // On its own day: a date other than the day the booking just stamped is
  // moved to that day's noon. An entry dated today keeps the real instant.
  if (entryDate !== null && entryDate !== familyDateKey(new Date(row.createdAt), timeZone)) {
    row.createdAt = entryDateCreatedAt(entryDate, timeZone);
    await deps.retimeTransaction(row.id, row.createdAt);
  }
  return {
    status: 201,
    body: { transaction: viewOf(row, timeZone), balance: booked.balanceCents / 100 },
  };
}

// ── removing one ─────────────────────────────────────────────────────────────

/**
 * Remove one entry and give its money back: the balance moves by exactly
 * the entry's amount, and lifetime savings by what the entry added to them
 * when it was booked — nothing else about the account changes. An id that
 * is not a transaction of this family is a 404, as everywhere in this API:
 * existence never leaks across families.
 */
export async function deletePocketMoneyTransaction(
  input: { familyId: string; txId: string },
  deps: PocketMoneyTransactionDeps,
): Promise<TransactionResult> {
  if (!UUID.test(input.txId)) {
    return fail(404, "not_found", "No such transaction in this family");
  }
  const found = await deps.findTransaction(input.familyId, input.txId);
  if (!found) {
    return fail(404, "not_found", "No such transaction in this family");
  }
  await deps.deleteTransaction(input.txId);
  const balanceCents = found.balanceCents - found.row.amountCents;
  const earned = found.row.amountCents > 0 && found.row.type !== "adjustment" ? found.row.amountCents : 0;
  const lifetimeSavedCents = Math.max(0, found.lifetimeSavedCents - earned);
  await deps.setAccountTotals(found.row.accountId, balanceCents, lifetimeSavedCents);
  return { status: 200, body: { ok: true, id: input.txId, balance: balanceCents / 100 } };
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
        .select("id, person_id")
        .eq("family_id", familyId)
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
  book: (input) => liveBookPocketMoney(input),
  async retimeTransaction(txId, createdAt) {
    must(
      await db().from("pocket_money_transactions")
        .update({ created_at: createdAt })
        .eq("id", txId)
        .select("id"),
      "date a transaction",
    );
  },
  async findTransaction(familyId, txId) {
    const tx = must(
      await db().from("pocket_money_transactions")
        .select("id, account_id, amount_cents, type, note, created_at")
        .eq("id", txId)
        .maybeSingle(),
      "read the transaction",
    ) as StoredRow | null;
    if (!tx) return null;
    const account = must(
      await db().from("pocket_money_accounts")
        .select("id, person_id, balance_cents, lifetime_saved_cents")
        .eq("id", tx.account_id)
        .eq("family_id", familyId)
        .maybeSingle(),
      "read the transaction's account",
    ) as { id: string; person_id: string; balance_cents: number | null; lifetime_saved_cents: number | null } | null;
    if (!account) return null;
    return {
      row: {
        id: tx.id, accountId: tx.account_id, personId: account.person_id,
        amountCents: tx.amount_cents, type: tx.type, note: tx.note, createdAt: tx.created_at,
      },
      balanceCents: account.balance_cents ?? 0,
      lifetimeSavedCents: account.lifetime_saved_cents ?? 0,
    };
  },
  async deleteTransaction(txId) {
    must(
      await db().from("pocket_money_transactions").delete().eq("id", txId).select("id"),
      "delete a transaction",
    );
  },
  async setAccountTotals(accountId, balanceCents, lifetimeSavedCents) {
    must(
      await db().from("pocket_money_accounts")
        .update({ balance_cents: balanceCents, lifetime_saved_cents: lifetimeSavedCents })
        .eq("id", accountId)
        .select("id"),
      "set the account's totals",
    );
  },
};
