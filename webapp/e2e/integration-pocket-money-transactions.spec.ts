import { test, expect } from "@playwright/test";
import {
  createPocketMoneyTransaction,
  deletePocketMoneyTransaction,
  entryDateCreatedAt,
  listPocketMoneyTransactions,
  parseTransactionBody,
  type PocketMoneyTransactionDeps,
  type TransactionListQuery,
} from "../src/lib/integration-pocket-money-transactions";
import type { BookingInput, BookingResult } from "../src/lib/pocket-money/booking";
import type { ChildLookup } from "../src/lib/pocket-money/children";

/**
 * Direct pocket-money entries through the Integration API: the parse, the
 * date an entry lands on, the booking refusals and the delete reversal run
 * against an in-memory store that counts what it was asked, so "nothing
 * was written" is a count of zero writes, not an absence of errors. The
 * wire behaviour — auth, the real tables, the real booking — is in
 * integration-pocket-money-transactions-live.spec.ts.
 */

const FAMILY = "11111111-1111-1111-1111-111111111111";
const EMMA = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001";
const MATTHEW = "aaaaaaaa-aaaa-4aaa-8aaa-000000000002";
const ADULT = "aaaaaaaa-aaaa-4aaa-8aaa-000000000003";
const NO_ACCOUNT = "aaaaaaaa-aaaa-4aaa-8aaa-000000000004";
const FOREIGN_TX = "bbbbbbbb-bbbb-4bbb-8bbb-000000000099";
const EMMA_ACCOUNT = "cccccccc-cccc-4ccc-8ccc-000000000001";
const MATTHEW_ACCOUNT = "cccccccc-cccc-4ccc-8ccc-000000000002";

const deposit = (over: Record<string, unknown> = {}) => ({
  person_id: EMMA, amount: 5, type: "deposit", ...over,
});

// ── the body, checked ────────────────────────────────────────────────────────

test.describe("parseTransactionBody", () => {
  test("accepts a minimal entry and a dated, noted one", () => {
    expect(parseTransactionBody(deposit())).toEqual({
      ok: true,
      value: { personId: EMMA, amountCents: 500, type: "deposit", note: null, entryDate: null },
    });
    expect(parseTransactionBody(deposit({ note: "  mowing  ", entry_date: "2026-11-01" }))).toEqual({
      ok: true,
      value: { personId: EMMA, amountCents: 500, type: "deposit", note: "mowing", entryDate: "2026-11-01" },
    });
  });

  test("an amount beyond the assistant cap is fine here — this is the trusted path", () => {
    expect(parseTransactionBody(deposit({ amount: 750.25 })).ok).toBe(true);
    expect(parseTransactionBody(deposit({ amount: 1_000_000 })).ok).toBe(false);
  });

  test("refuses what is not an entry", () => {
    const bad: unknown[] = [
      null, [], {},
      deposit({ person_id: "not-a-uuid" }),
      deposit({ amount: 0 }),
      deposit({ amount: -5 }),
      deposit({ amount: 0.001 }),
      deposit({ amount: "5" }),
      deposit({ type: "manual_deposit" }),
      deposit({ type: "gift" }),
      deposit({ note: 42 }),
      deposit({ note: "x".repeat(1001) }),
      deposit({ entry_date: "2026-02-30" }),
      deposit({ entry_date: "01.11.2026" }),
      deposit({ entry_date: 20261101 }),
    ];
    for (const body of bad) {
      expect(parseTransactionBody(body).ok, JSON.stringify(body)).toBe(false);
    }
  });
});

// ── the day an entry lands on ────────────────────────────────────────────────

test.describe("entryDateCreatedAt", () => {
  test("noon in the family's zone, winter and summer", () => {
    expect(entryDateCreatedAt("2026-01-15", "Europe/Berlin")).toBe("2026-01-15T11:00:00.000Z"); // CET, UTC+1
    expect(entryDateCreatedAt("2026-07-15", "Europe/Berlin")).toBe("2026-07-15T10:00:00.000Z"); // CEST, UTC+2
    expect(entryDateCreatedAt("2026-03-29", "Europe/Berlin")).toBe("2026-03-29T10:00:00.000Z"); // spring-forward day: noon is CEST
    expect(entryDateCreatedAt("2026-11-19", "America/Los_Angeles")).toBe("2026-11-19T20:00:00.000Z"); // PST, UTC-8
  });
});

// ── a fake store ─────────────────────────────────────────────────────────────

interface FakeTx {
  id: string; accountId: string; personId: string;
  amountCents: number; type: string; note: string | null; createdAt: string;
}

class FakeStore implements PocketMoneyTransactionDeps {
  timeZone = "Europe/Berlin";
  children = new Map<string, ChildLookup>();
  accountList: { accountId: string; personId: string }[] = [];
  totals = new Map<string, { balanceCents: number; lifetimeSavedCents: number }>();
  txs = new Map<string, FakeTx>();
  bookCalls: BookingInput[] = [];
  retimeCalls: { txId: string; createdAt: string }[] = [];
  deleteCalls: string[] = [];
  setTotalsCalls: { accountId: string; balanceCents: number; lifetimeSavedCents: number }[] = [];
  lastQuery: TransactionListQuery | null = null;
  bookResult: BookingResult | null = null;
  private seq = 0;

  addChild(personId: string, accountId: string, balanceCents: number) {
    this.children.set(personId, {
      status: "ok", name: "Kid",
      account: { id: accountId, currency: "USD", balanceCents },
    });
    this.accountList.push({ accountId, personId });
    this.totals.set(accountId, { balanceCents, lifetimeSavedCents: 0 });
  }

  seedTx(row: FakeTx, balanceCents: number, lifetimeSavedCents: number) {
    this.txs.set(row.id, row);
    this.totals.set(row.accountId, { balanceCents, lifetimeSavedCents });
  }

  async lookupChild(_familyId: string, personId: string): Promise<ChildLookup> {
    return this.children.get(personId) ?? { status: "no_person" };
  }
  async familyTimeZone(): Promise<string> {
    return this.timeZone;
  }
  async familyAccounts(): Promise<{ accountId: string; personId: string }[]> {
    return this.accountList;
  }
  async listTransactions(query: TransactionListQuery) {
    this.lastQuery = query;
    const accountIds = new Set(query.accounts.map((a) => a.accountId));
    const all = [...this.txs.values()]
      .filter((t) => accountIds.has(t.accountId))
      .filter((t) => query.fromIso === null || t.createdAt >= query.fromIso)
      .filter((t) => query.toIso === null || t.createdAt < query.toIso)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return {
      rows: all.slice(query.offset, query.offset + query.limit),
      hasMore: all.length > query.offset + query.limit,
    };
  }
  async book(input: BookingInput): Promise<BookingResult> {
    this.bookCalls.push(input);
    if (this.bookResult) return this.bookResult;
    const totals = this.totals.get(input.accountId);
    if (!totals) return { ok: false, error: "not_found" };
    if (totals.balanceCents + input.amountCents < 0) return { ok: false, error: "insufficient_funds" };
    totals.balanceCents += input.amountCents;
    if (input.amountCents > 0 && input.type !== "adjustment") totals.lifetimeSavedCents += input.amountCents;
    const id = `dddddddd-dddd-4ddd-8ddd-${String(++this.seq).padStart(12, "0")}`;
    const createdAt = new Date().toISOString();
    this.txs.set(id, {
      id, accountId: input.accountId,
      personId: [...this.children.entries()].find(([, c]) => c.status === "ok" && c.account.id === input.accountId)?.[0] ?? "",
      amountCents: input.amountCents, type: input.type, note: input.note ?? null, createdAt,
    });
    return {
      ok: true,
      transaction: {
        id, account_id: input.accountId, amount_cents: input.amountCents,
        type: input.type, note: input.note ?? null, created_at: createdAt,
      },
      balanceCents: totals.balanceCents,
    };
  }
  async retimeTransaction(txId: string, createdAt: string): Promise<void> {
    this.retimeCalls.push({ txId, createdAt });
    const tx = this.txs.get(txId);
    if (tx) tx.createdAt = createdAt;
  }
  async findTransaction(_familyId: string, txId: string) {
    const row = this.txs.get(txId);
    if (!row) return null;
    const totals = this.totals.get(row.accountId);
    if (!totals) return null;
    return { row, balanceCents: totals.balanceCents, lifetimeSavedCents: totals.lifetimeSavedCents };
  }
  async deleteTransaction(txId: string): Promise<void> {
    this.deleteCalls.push(txId);
    this.txs.delete(txId);
  }
  async setAccountTotals(accountId: string, balanceCents: number, lifetimeSavedCents: number): Promise<void> {
    this.setTotalsCalls.push({ accountId, balanceCents, lifetimeSavedCents });
    this.totals.set(accountId, { balanceCents, lifetimeSavedCents });
  }
}

function storeWithEmma(balanceCents = 2000): FakeStore {
  const store = new FakeStore();
  store.addChild(EMMA, EMMA_ACCOUNT, balanceCents);
  store.addChild(MATTHEW, MATTHEW_ACCOUNT, 0);
  store.children.set(ADULT, { status: "not_a_child", name: "Grown-up" });
  store.children.set(NO_ACCOUNT, { status: "no_account", name: "Purse-less" });
  return store;
}

// ── reading ──────────────────────────────────────────────────────────────────

test.describe("listPocketMoneyTransactions", () => {
  test("views carry the entry date in the family's zone, newest first", async () => {
    const store = storeWithEmma();
    store.seedTx(
      { id: "t1", accountId: EMMA_ACCOUNT, personId: EMMA, amountCents: 500, type: "manual_deposit", note: "mowing", createdAt: "2026-01-15T23:30:00.000Z" },
      2000, 0,
    );
    store.seedTx(
      { id: "t2", accountId: EMMA_ACCOUNT, personId: EMMA, amountCents: -300, type: "withdrawal", note: null, createdAt: "2026-01-10T12:00:00.000Z" },
      2000, 0,
    );
    const result = await listPocketMoneyTransactions({ familyId: FAMILY }, store);
    expect(result.status).toBe(200);
    // 23:30 UTC is already the 16th in Berlin.
    expect(result.body).toEqual({
      has_more: false,
      transactions: [
        { id: "t1", person_id: EMMA, account_id: EMMA_ACCOUNT, amount: 5, type: "manual_deposit", entry_date: "2026-01-16", note: "mowing", created_at: "2026-01-15T23:30:00.000Z" },
        { id: "t2", person_id: EMMA, account_id: EMMA_ACCOUNT, amount: -3, type: "withdrawal", entry_date: "2026-01-10", note: null, created_at: "2026-01-10T12:00:00.000Z" },
      ],
    });
  });

  test("the date range becomes the family's midnights, and the person filter narrows the accounts", async () => {
    const store = storeWithEmma();
    await listPocketMoneyTransactions({ familyId: FAMILY, personId: EMMA, from: "2026-01-02", to: "2026-01-02" }, store);
    expect(store.lastQuery?.accounts).toEqual([{ accountId: EMMA_ACCOUNT, personId: EMMA }]);
    expect(store.lastQuery?.fromIso).toBe("2026-01-01T23:00:00.000Z");
    expect(store.lastQuery?.toIso).toBe("2026-01-02T23:00:00.000Z");
  });

  test("a person with no account here filters to nothing, and bad filters are 400s", async () => {
    const store = storeWithEmma();
    const empty = await listPocketMoneyTransactions({ familyId: FAMILY, personId: NO_ACCOUNT }, store);
    expect(empty).toEqual({ status: 200, body: { transactions: [], has_more: false } });
    for (const input of [
      { personId: "not-a-uuid" },
      { from: "2026-02-30" },
      { to: "yesterday" },
      { from: "2026-02-01", to: "2026-01-01" },
    ]) {
      const refused = await listPocketMoneyTransactions({ familyId: FAMILY, ...input }, store);
      expect(refused.status, JSON.stringify(input)).toBe(400);
      expect(refused.body.code).toBe("invalid_request");
    }
  });

  test("the page counts clamp instead of failing", async () => {
    const store = storeWithEmma();
    await listPocketMoneyTransactions({ familyId: FAMILY, limit: "9999", offset: "-3" }, store);
    expect(store.lastQuery?.limit).toBe(500);
    expect(store.lastQuery?.offset).toBe(0);
    await listPocketMoneyTransactions({ familyId: FAMILY, limit: "abc" }, store);
    expect(store.lastQuery?.limit).toBe(100);
  });
});

// ── booking one directly ─────────────────────────────────────────────────────

test.describe("createPocketMoneyTransaction", () => {
  test("a deposit books at once as a manual_deposit, signed positive", async () => {
    const store = storeWithEmma();
    const result = await createPocketMoneyTransaction({ familyId: FAMILY, body: deposit({ note: "mowing" }) }, store);
    expect(result.status).toBe(201);
    expect(store.bookCalls).toEqual([{
      familyId: FAMILY, accountId: EMMA_ACCOUNT, amountCents: 500, type: "manual_deposit", note: "mowing",
    }]);
    expect(store.retimeCalls).toEqual([]);
    const body = result.body as { transaction: { amount: number; type: string; entry_date: string }; balance: number };
    expect(body.transaction.amount).toBe(5);
    expect(body.transaction.type).toBe("manual_deposit");
    expect(body.balance).toBe(25);
  });

  test("a backdated entry is moved to noon on its day in the family's zone", async () => {
    const store = storeWithEmma();
    const result = await createPocketMoneyTransaction(
      { familyId: FAMILY, body: deposit({ entry_date: "2026-11-01" }) },
      store,
    );
    expect(result.status).toBe(201);
    expect(store.retimeCalls).toEqual([{ txId: expect.any(String), createdAt: "2026-11-01T11:00:00.000Z" }]);
    const body = result.body as { transaction: { entry_date: string; created_at: string } };
    expect(body.transaction.entry_date).toBe("2026-11-01");
    expect(body.transaction.created_at).toBe("2026-11-01T11:00:00.000Z");
  });

  test("an entry dated today keeps the instant it was booked at", async () => {
    const store = storeWithEmma();
    const todayBerlin = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(new Date());
    const result = await createPocketMoneyTransaction(
      { familyId: FAMILY, body: deposit({ entry_date: todayBerlin }) },
      store,
    );
    expect(result.status).toBe(201);
    expect(store.retimeCalls).toEqual([]);
  });

  test("a withdrawal signs negative, and one beyond the balance is refused before anything is booked", async () => {
    const store = storeWithEmma(300);
    const refused = await createPocketMoneyTransaction(
      { familyId: FAMILY, body: deposit({ amount: 5, type: "withdrawal" }) },
      store,
    );
    expect(refused.status).toBe(400);
    expect(refused.body.reason).toBe("insufficient_funds");
    expect(store.bookCalls).toEqual([]);

    const booked = await createPocketMoneyTransaction(
      { familyId: FAMILY, body: deposit({ amount: 3, type: "withdrawal" }) },
      store,
    );
    expect(booked.status).toBe(201);
    expect(store.bookCalls[0].amountCents).toBe(-300);
    expect(store.bookCalls[0].type).toBe("withdrawal");
  });

  test("the child checks answer as the booking request's do", async () => {
    const store = storeWithEmma();
    const cases: [string, number, string][] = [
      [FOREIGN_TX.replace("bbbbbbbb", "aaaaaaaa"), 404, "no_person"],
      [ADULT, 400, "not_a_child"],
      [NO_ACCOUNT, 404, "no_account"],
    ];
    for (const [personId, status, reason] of cases) {
      const result = await createPocketMoneyTransaction({ familyId: FAMILY, body: deposit({ person_id: personId }) }, store);
      expect(result.status, personId).toBe(status);
      expect(result.body.reason).toBe(reason);
    }
    expect(store.bookCalls).toEqual([]);
  });

  test("a booking that loses the race to the balance answers insufficient_funds", async () => {
    const store = storeWithEmma();
    store.bookResult = { ok: false, error: "insufficient_funds" };
    const result = await createPocketMoneyTransaction(
      { familyId: FAMILY, body: deposit({ amount: 5, type: "withdrawal" }) },
      store,
    );
    expect(result.status).toBe(400);
    expect(result.body.reason).toBe("insufficient_funds");
  });
});

// ── removing one ─────────────────────────────────────────────────────────────

test.describe("deletePocketMoneyTransaction", () => {
  const txId = "eeeeeeee-eeee-4eee-8eee-000000000001";

  test("removing a deposit gives its money and its lifetime savings back", async () => {
    const store = storeWithEmma();
    store.seedTx(
      { id: txId, accountId: EMMA_ACCOUNT, personId: EMMA, amountCents: 500, type: "manual_deposit", note: null, createdAt: "2026-01-10T12:00:00.000Z" },
      2000, 1500,
    );
    const result = await deletePocketMoneyTransaction({ familyId: FAMILY, txId }, store);
    expect(result).toEqual({ status: 200, body: { ok: true, id: txId, balance: 15 } });
    expect(store.deleteCalls).toEqual([txId]);
    expect(store.setTotalsCalls).toEqual([{ accountId: EMMA_ACCOUNT, balanceCents: 1500, lifetimeSavedCents: 1000 }]);
  });

  test("removing a withdrawal restores the balance and leaves lifetime savings alone", async () => {
    const store = storeWithEmma();
    store.seedTx(
      { id: txId, accountId: EMMA_ACCOUNT, personId: EMMA, amountCents: -300, type: "withdrawal", note: null, createdAt: "2026-01-10T12:00:00.000Z" },
      1700, 1500,
    );
    const result = await deletePocketMoneyTransaction({ familyId: FAMILY, txId }, store);
    expect(result.status).toBe(200);
    expect(store.setTotalsCalls).toEqual([{ accountId: EMMA_ACCOUNT, balanceCents: 2000, lifetimeSavedCents: 1500 }]);
  });

  test("removing an adjustment moves the balance but never lifetime savings", async () => {
    const store = storeWithEmma();
    store.seedTx(
      { id: txId, accountId: EMMA_ACCOUNT, personId: EMMA, amountCents: 200, type: "adjustment", note: null, createdAt: "2026-01-10T12:00:00.000Z" },
      2000, 1500,
    );
    const result = await deletePocketMoneyTransaction({ familyId: FAMILY, txId }, store);
    expect(result.status).toBe(200);
    expect(store.setTotalsCalls).toEqual([{ accountId: EMMA_ACCOUNT, balanceCents: 1800, lifetimeSavedCents: 1500 }]);
  });

  test("an id that is not this family's transaction is a 404 and deletes nothing", async () => {
    const store = storeWithEmma();
    for (const id of [FOREIGN_TX, "not-a-uuid"]) {
      const result = await deletePocketMoneyTransaction({ familyId: FAMILY, txId: id }, store);
      expect(result.status, id).toBe(404);
      expect(result.body.code).toBe("not_found");
    }
    expect(store.deleteCalls).toEqual([]);
    expect(store.setTotalsCalls).toEqual([]);
  });
});
