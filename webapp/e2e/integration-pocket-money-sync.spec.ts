import { test, expect } from "@playwright/test";
import {
  LEDGER_SYNC_MAX_ENTRIES, parseLedgerSyncBody, reconcileLedgerPocketMoney, type LedgerSyncDeps,
} from "../src/lib/integration-pocket-money-sync";

/**
 * POST /pocket-money/ledger-sync, the part in TypeScript: the body's checks
 * and how the SQL function's answer becomes HTTP. What the push may touch —
 * owned rows only, the guards, dry run, the balance — is the SQL function's,
 * and integration-sync-db.spec.ts tests it on a real database.
 */

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const TODAY = "2026-12-02";
const entry = (over: Record<string, unknown> = {}) => ({
  entry_id: 1, amount_cents: 500, note: "mowing", entry_date: "2026-11-01", auto: false, ...over,
});
const body = (entries: unknown[], extra: Record<string, unknown> = {}) => ({ accounts: [{ account_id: ACCOUNT, entries }], ...extra });
const refused = (b: unknown) => {
  const r = parseLedgerSyncBody(b, TODAY);
  return r.ok ? null : r.error;
};

test.describe("the body", () => {
  test("a well-formed push parses, flags default to false", () => {
    const r = parseLedgerSyncBody(body([entry(), entry({ entry_id: 2, amount_cents: -200, note: "" })]), TODAY);
    expect(r).toEqual({
      ok: true,
      value: {
        dryRun: false, allowMassDelete: false,
        accounts: [{ account_id: ACCOUNT, entries: [
          { entry_id: 1, amount_cents: 500, note: "mowing", entry_date: "2026-11-01", auto: false },
          { entry_id: 2, amount_cents: -200, note: null, entry_date: "2026-11-01", auto: false },
        ] }],
      },
    });
    const flagged = parseLedgerSyncBody(body([], { dry_run: true, allow_mass_delete: true }), TODAY);
    expect(flagged.ok && flagged.value).toMatchObject({ dryRun: true, allowMassDelete: true });
  });

  test("an empty entries list parses: refusing it is the guard's job, with the flag as the way through", () => {
    expect(parseLedgerSyncBody(body([]), TODAY).ok).toBe(true);
  });

  test("refusals", () => {
    expect(refused(null)).toMatch(/JSON object/);
    expect(refused({ accounts: [] })).toMatch(/non-empty/);
    expect(refused({ accounts: [{ account_id: "nope", entries: [] }] })).toMatch(/account_id/);
    expect(refused({ accounts: [{ account_id: ACCOUNT, entries: [] }, { account_id: ACCOUNT.toUpperCase(), entries: [] }] })).toMatch(/twice/);
    expect(refused(body([entry(), entry()]))).toMatch(/listed twice/);
    expect(refused(body([entry({ entry_id: 0 })]))).toMatch(/positive integer/);
    expect(refused(body([entry({ amount_cents: 0 })]))).toMatch(/non-zero/);
    expect(refused(body([entry({ amount_cents: 1.5 })]))).toMatch(/non-zero integer/);
    expect(refused(body([entry({ amount_cents: 100_000_000 })]))).toMatch(/non-zero integer/);
    expect(refused(body([entry({ note: 5 })]))).toMatch(/note/);
    expect(refused(body([entry({ entry_date: "2026-02-30" })]))).toMatch(/real date/);
    expect(refused(body([entry({ entry_date: "2026-12-03" })]))).toMatch(/between 2000-01-01 and today/);
    expect(refused(body([entry({ entry_date: "1999-12-31" })]))).toMatch(/between 2000-01-01/);
    expect(refused(body([entry({ auto: "yes" })]))).toMatch(/auto/);
    expect(refused(body([entry({ auto: true, amount_cents: -5 })]))).toMatch(/must be positive/);
    expect(refused(body([], { dry_run: "true" }))).toMatch(/dry_run/);
    expect(refused(body([], { allow_mass_delete: 1 }))).toMatch(/allow_mass_delete/);
    const many = Array.from({ length: LEDGER_SYNC_MAX_ENTRIES + 1 }, (_, i) => entry({ entry_id: i + 1 }));
    expect(refused(body(many))).toMatch(/at most/);
  });
});

test.describe("the answer", () => {
  function deps(answer: Record<string, unknown>, seen: unknown[] = []): LedgerSyncDeps {
    return {
      timeZone: async () => "America/New_York",
      now: () => new Date("2026-12-02T03:00:00Z"), // still Dec 1 in New York
      apply: async (args) => { seen.push(args); return answer; },
    };
  }
  const input = (b: unknown) => ({ familyId: "fam", tokenId: "tok", tokenName: "Ledger", body: b });

  test("today is the family's today: an entry dated the server's today is still in the future there", async () => {
    const r = await reconcileLedgerPocketMoney(input(body([entry({ entry_date: "2026-12-02" })])), deps({ ok: true }));
    expect(r.status).toBe(400);
  });

  test("the family's zone, the token and the flags reach the function", async () => {
    const seen: any[] = [];
    const r = await reconcileLedgerPocketMoney(
      input(body([entry()], { dry_run: true })),
      deps({ ok: true, dry_run: true, inserted: 1, accounts: [{ account_id: ACCOUNT, balance_cents: 500 }] }, seen),
    );
    expect(seen[0]).toMatchObject({ familyId: "fam", timeZone: "America/New_York", dryRun: true, allowMassDelete: false, tokenId: "tok", tokenName: "Ledger" });
    expect(r).toEqual({ status: 200, body: { dry_run: true, inserted: 1, accounts: [{ account_id: ACCOUNT, balance_cents: 500 }], balances: { [ACCOUNT]: 500 } } });
  });

  test("refusals become 400 and 409, and say nothing was changed", async () => {
    const unknown = await reconcileLedgerPocketMoney(input(body([entry()])), deps({ ok: false, error: "unknown_account", account_id: ACCOUNT }));
    expect(unknown).toMatchObject({ status: 400, body: { code: "invalid_request", reason: "unknown_account" } });
    const mass = await reconcileLedgerPocketMoney(input(body([])), deps({ ok: false, error: "mass_delete", accounts: [{ reason: "no_entries" }] }));
    expect(mass).toMatchObject({ status: 409, body: { reason: "mass_delete", accounts: [{ reason: "no_entries" }] } });
    expect(String(mass.body.error)).toContain("nothing was changed");
    const funds = await reconcileLedgerPocketMoney(input(body([entry()])), deps({ ok: false, error: "insufficient_funds", account_id: ACCOUNT }));
    expect(funds).toMatchObject({ status: 409, body: { reason: "insufficient_funds" } });
    const adopted = await reconcileLedgerPocketMoney(input(body([entry()])), deps({ ok: false, error: "adopted_amount", account_id: ACCOUNT, entry_id: 1 }));
    expect(adopted).toMatchObject({ status: 409, body: { reason: "adopted_amount", entry_id: 1 } });
  });

  test("a body refused in TypeScript never reaches the database", async () => {
    const seen: unknown[] = [];
    await reconcileLedgerPocketMoney(input({ accounts: "x" }), deps({ ok: true }, seen));
    expect(seen).toEqual([]);
  });
});
