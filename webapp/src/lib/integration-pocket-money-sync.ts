/**
 * A pocket-money ledger kept in an outside app, mirrored through the
 * Integration API (POST /api/integration/v1/pocket-money/ledger-sync).
 *
 * The push is the ledger's FULL state for the accounts it names, and the
 * answer is a reconcile. What that reconcile may touch is the whole safety
 * story, and it lives in one SQL function, `ledger_sync_apply()`
 * (docker/migrations/107_integration_sync.sql), so it runs in one
 * transaction per push under a per-family lock:
 *
 *   - Only rows the sync booked itself are ever reversed or rebooked. It
 *     may adopt an existing row on a strict match (amount, type and day all
 *     equal, as many entries as rows of that key), and only one a parent
 *     could have booked by hand; an adopted row's note and day follow the
 *     ledger, its amount never does (409), and when the ledger drops the
 *     entry the row is released, not reversed. The allowance and interest
 *     the server books, a goal's or an approved request's withdrawal: never
 *     adopted, never touched. The pairings are `ledger_sync_mirror`.
 *   - Every balance change is `book_pocket_money()` or
 *     `reverse_pocket_money_transaction()`: deltas under the account's row
 *     lock, never below zero, so the allowance cron running alongside keeps
 *     its booking. The balance is the result, not something the push sets.
 *   - `dry_run` runs the same code and rolls it back.
 *   - A push that would remove more than a few of the sync's own rows, or
 *     all of them, or that sends an account with no entries, is refused
 *     (409) unless it says `allow_mass_delete: true`.
 *   - Each applied push that changed something is recorded, with the token,
 *     in `integration_sync_runs`.
 *
 * This file checks the body and turns the function's answer into HTTP.
 * Entries are dated noon of their day in the family's time zone: noon
 * belongs to its day however a reader's clock is set and is never inside a
 * DST gap.
 */

import { createAdminClient } from "@/lib/db/server";
import { familyDateKey } from "@/lib/family-time";
import { asJson } from "@/lib/db/json";

// ── the wire shape ───────────────────────────────────────────────────────────

/** A ledger note is a household scribble, not a document. */
export const LEDGER_NOTE_MAX = 1000;
/** A cap so a broken client cannot ask for a hundred thousand writes in one request. */
export const LEDGER_SYNC_MAX_ACCOUNTS = 100;
export const LEDGER_SYNC_MAX_ENTRIES = 20_000;
/** 999,999.99 in the account's currency — a sanity bound. */
export const LEDGER_SYNC_MAX_AMOUNT_CENTS = 99_999_999;
/** No entry may be dated before this; nothing after the family's today. */
export const EARLIEST_ENTRY_DATE = "2000-01-01";

export interface LedgerEntryInput {
  entry_id: number;
  amount_cents: number;
  note: string | null;
  /** `YYYY-MM-DD`, the day the ledger dates the entry. */
  entry_date: string;
  /** True when the ledger created the entry itself (a recurring allowance). */
  auto: boolean;
}

export interface LedgerAccountInput {
  account_id: string;
  entries: LedgerEntryInput[];
}

export interface LedgerSyncRequest {
  accounts: LedgerAccountInput[];
  dryRun: boolean;
  allowMassDelete: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

export function isRealDate(value: string): boolean {
  if (!DATE_SHAPE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** An optional boolean flag: absent is false, anything but a boolean is refused. */
function flag(value: unknown): boolean | null {
  if (value === undefined || value === null) return false;
  return typeof value === "boolean" ? value : null;
}

/**
 * The body, checked: the ledger's full state, or the 400 that says what is
 * wrong. `today` is the family's date (`YYYY-MM-DD`); no entry may be dated
 * after it.
 */
export function parseLedgerSyncBody(body: unknown, today: string):
  | { ok: true; value: LedgerSyncRequest }
  | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "A JSON object body is required" };
  }
  const b = body as Record<string, unknown>;
  const dryRun = flag(b.dry_run);
  const allowMassDelete = flag(b.allow_mass_delete);
  if (dryRun === null) return { ok: false, error: "dry_run must be true or false" };
  if (allowMassDelete === null) return { ok: false, error: "allow_mass_delete must be true or false" };
  if (!Array.isArray(b.accounts) || b.accounts.length === 0) {
    return { ok: false, error: "accounts must be a non-empty array" };
  }
  if (b.accounts.length > LEDGER_SYNC_MAX_ACCOUNTS) {
    return { ok: false, error: `accounts must list at most ${LEDGER_SYNC_MAX_ACCOUNTS} accounts` };
  }
  const accounts: LedgerAccountInput[] = [];
  const seenAccounts = new Set<string>();
  let totalEntries = 0;
  for (const rawAccount of b.accounts) {
    if (!rawAccount || typeof rawAccount !== "object" || Array.isArray(rawAccount)) {
      return { ok: false, error: "each account must be an object" };
    }
    const a = rawAccount as Record<string, unknown>;
    if (typeof a.account_id !== "string" || !UUID.test(a.account_id)) {
      return { ok: false, error: "account_id must be the id of a pocket money account (GET /pocket-money)" };
    }
    const accountId = a.account_id.toLowerCase();
    if (seenAccounts.has(accountId)) {
      return { ok: false, error: `account ${a.account_id} is listed twice` };
    }
    seenAccounts.add(accountId);
    if (!Array.isArray(a.entries)) {
      return { ok: false, error: `entries for account ${a.account_id} must be an array` };
    }
    totalEntries += a.entries.length;
    if (totalEntries > LEDGER_SYNC_MAX_ENTRIES) {
      return { ok: false, error: `a push may carry at most ${LEDGER_SYNC_MAX_ENTRIES} entries` };
    }
    const entries: LedgerEntryInput[] = [];
    const seenEntries = new Set<number>();
    for (const rawEntry of a.entries) {
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
        return { ok: false, error: "each entry must be an object" };
      }
      const e = rawEntry as Record<string, unknown>;
      if (typeof e.entry_id !== "number" || !Number.isSafeInteger(e.entry_id) || e.entry_id < 1) {
        return { ok: false, error: "entry_id must be a positive integer (the ledger's own id for the entry)" };
      }
      if (seenEntries.has(e.entry_id)) {
        return { ok: false, error: `entry ${e.entry_id} is listed twice for account ${a.account_id}` };
      }
      seenEntries.add(e.entry_id);
      if (
        typeof e.amount_cents !== "number" || !Number.isInteger(e.amount_cents) || e.amount_cents === 0
        || Math.abs(e.amount_cents) > LEDGER_SYNC_MAX_AMOUNT_CENTS
      ) {
        return { ok: false, error: `entry ${e.entry_id}: amount_cents must be a non-zero integer number of cents` };
      }
      let note: string | null = null;
      if (e.note !== undefined && e.note !== null) {
        if (typeof e.note !== "string") return { ok: false, error: `entry ${e.entry_id}: note must be a string` };
        if (e.note.length > LEDGER_NOTE_MAX) {
          return { ok: false, error: `entry ${e.entry_id}: note must be at most ${LEDGER_NOTE_MAX} characters` };
        }
        note = e.note.length > 0 ? e.note : null;
      }
      if (typeof e.entry_date !== "string" || !isRealDate(e.entry_date)) {
        return { ok: false, error: `entry ${e.entry_id}: entry_date must be a real date as YYYY-MM-DD` };
      }
      if (e.entry_date < EARLIEST_ENTRY_DATE || e.entry_date > today) {
        return { ok: false, error: `entry ${e.entry_id}: entry_date must be between ${EARLIEST_ENTRY_DATE} and today (${today})` };
      }
      if (typeof e.auto !== "boolean") {
        return { ok: false, error: `entry ${e.entry_id}: auto must be true or false` };
      }
      if (e.auto && e.amount_cents < 0) {
        return { ok: false, error: `entry ${e.entry_id}: an automatic entry (an allowance) must be positive` };
      }
      entries.push({ entry_id: e.entry_id, amount_cents: e.amount_cents, note, entry_date: e.entry_date, auto: e.auto });
    }
    accounts.push({ account_id: accountId, entries });
  }
  return { ok: true, value: { accounts, dryRun, allowMassDelete } };
}

// ── the push ─────────────────────────────────────────────────────────────────

export interface LedgerSyncResult {
  status: number;
  body: Record<string, unknown>;
}

/** What the push needs from the outside world; the live one is below. */
export interface LedgerSyncDeps {
  timeZone: (familyId: string) => Promise<string>;
  apply: (args: {
    familyId: string; timeZone: string; accounts: LedgerAccountInput[];
    dryRun: boolean; allowMassDelete: boolean; tokenId: string; tokenName: string;
  }) => Promise<Record<string, unknown>>;
  now?: () => Date;
}

const fail = (status: number, code: string, error: string, extra: Record<string, unknown> = {}): LedgerSyncResult =>
  ({ status, body: { error, code, ...extra } });

/** The function's answer, with the account balances in cents and in currency units. */
function okBody(answer: Record<string, unknown>): Record<string, unknown> {
  const accounts = Array.isArray(answer.accounts) ? (answer.accounts as Record<string, unknown>[]) : [];
  const balances: Record<string, number> = {};
  for (const a of accounts) balances[String(a.account_id)] = Number(a.balance_cents);
  const { ok: _ok, ...rest } = answer;
  return { ...rest, balances };
}

export async function reconcileLedgerPocketMoney(
  input: { familyId: string; tokenId: string; tokenName: string; body: unknown },
  deps: LedgerSyncDeps,
): Promise<LedgerSyncResult> {
  const timeZone = await deps.timeZone(input.familyId);
  const today = familyDateKey((deps.now ?? (() => new Date()))(), timeZone);
  const parsed = parseLedgerSyncBody(input.body, today);
  if (!parsed.ok) return fail(400, "invalid_request", parsed.error);

  const answer = await deps.apply({
    familyId: input.familyId, timeZone, accounts: parsed.value.accounts,
    dryRun: parsed.value.dryRun, allowMassDelete: parsed.value.allowMassDelete,
    tokenId: input.tokenId, tokenName: input.tokenName,
  });
  if (answer.ok === true) return { status: 200, body: okBody(answer) };
  switch (answer.error) {
    case "unknown_account":
      return fail(400, "invalid_request",
        `Account ${String(answer.account_id)} is not a pocket money account of this family; nothing was changed`,
        { reason: "unknown_account", account_id: answer.account_id });
    case "mass_delete":
      return fail(409, "conflict",
        "This push would remove more of the entries it booked than a sync normally does, or sends an account with no entries; nothing was changed. Check it with dry_run, and send allow_mass_delete: true if it is meant.",
        { reason: "mass_delete", accounts: answer.accounts, dry_run: answer.dry_run });
    case "insufficient_funds":
      return fail(409, "conflict",
        `The push would take account ${String(answer.account_id)} below zero (money booked here has already been spent); nothing was changed`,
        { reason: "insufficient_funds", account_id: answer.account_id, dry_run: answer.dry_run });
    case "adopted_amount":
      return fail(409, "conflict",
        `Entry ${String(answer.entry_id)} took over a booking made in Tiedenwerk, and a push never changes such a booking's amount; change it there. Nothing was changed`,
        { reason: "adopted_amount", account_id: answer.account_id, entry_id: answer.entry_id, dry_run: answer.dry_run });
    default:
      throw new Error(`ledger_sync_apply answered ${JSON.stringify(answer).slice(0, 200)}`);
  }
}

// ── the live wiring ──────────────────────────────────────────────────────────

export function liveLedgerSyncDeps(timeZone: (familyId: string) => Promise<string>): LedgerSyncDeps {
  return {
    timeZone,
    async apply(args) {
      const { data, error } = await createAdminClient().rpc("ledger_sync_apply", {
        p_family_id: args.familyId,
        p_time_zone: args.timeZone,
        p_accounts: asJson(args.accounts),
        p_dry_run: args.dryRun,
        p_allow_mass_delete: args.allowMassDelete,
        p_token_id: args.tokenId,
        p_token_name: args.tokenName,
      });
      if (error) throw new Error(`ledger_sync_apply failed: ${error.message}`);
      return (data ?? {}) as Record<string, unknown>;
    },
  };
}
