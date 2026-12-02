import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { execFileSync } from "child_process";
import { createThrowawayFamily, deleteThrowawayFamily } from "./throwaway-family";
import { dbContainer } from "./whole-database";
import { generateIntegrationToken } from "../src/lib/integration-auth";

/**
 * POST /api/integration/v1/pocket-money/ledger-sync over HTTP, against a
 * stack: only a hand-made token with pocket_money:manage gets in (an
 * assistant's never, even with the scope on its row), the push books real
 * rows and leaves the board's alone, the guard answers 409, and another
 * family's account is refused. The rules themselves are the SQL function's
 * (integration-sync-db.spec.ts); this is the wiring proof, in families of
 * its own.
 */

const FAMILY_CODE = process.env.FAMILY_CODE;
test.skip(!FAMILY_CODE, "needs a running stack (FAMILY_CODE)");

function psql(sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-c", sql],
    { encoding: "utf8" },
  ).trim();
}

const sqlLit = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** A child with a pocket-money account in the family; returns the account id. */
function seedChild(familyId: string, name: string): string {
  const personId = psql(
    `INSERT INTO people (family_id, name, is_child) VALUES (${sqlLit(familyId)}, ${sqlLit(name)}, true) RETURNING id`,
  );
  return psql(
    `INSERT INTO pocket_money_accounts (family_id, person_id, currency) VALUES (${sqlLit(familyId)}, ${sqlLit(personId)}, 'USD') RETURNING id`,
  );
}

/** An integration token, as Settings (or, with a client id, the OAuth flow) would mint it; returns the plaintext. */
function seedToken(familyId: string, scopes: string[], oauthClient: string | null = null): string {
  const { token, hash } = generateIntegrationToken();
  psql(
    `INSERT INTO integration_tokens (family_id, name, token_hash, scopes, oauth_client_id) VALUES (${sqlLit(familyId)}, 'e2e ledger sync', ${sqlLit(hash)}, ARRAY[${scopes.map(sqlLit).join(",")}], ${oauthClient ? sqlLit(oauthClient) : "NULL"})`,
  );
  return token;
}

const entry = (over: Record<string, unknown> = {}) => ({
  entry_id: 1, amount_cents: 500, note: "mowing", entry_date: "2026-11-01", auto: false, ...over,
});

function push(request: APIRequestContext, token: string | null, body: unknown) {
  return request.post("/api/integration/v1/pocket-money/ledger-sync", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    data: body as Record<string, unknown>,
  });
}

async function withFamily(page: Page, label: string, body: (familyId: string) => Promise<void>) {
  await page.goto("/join", { waitUntil: "domcontentloaded" });
  const name = `claude-${label}-${test.info().project.name}-${Date.now()}`;
  const familyId = await createThrowawayFamily(page, name);
  try {
    await body(familyId);
  } finally {
    await deleteThrowawayFamily(page, familyId, name);
  }
}

test("the ledger push reconciles over HTTP, only with a hand-made manage token, and only for its own family", async ({ page, request }) => {
  test.setTimeout(120_000);
  await withFamily(page, "ledgersync", async (familyId) => {
    const account = seedChild(familyId, "Ledger Kid");
    const token = seedToken(familyId, ["pocket_money:manage"]);
    const writeOnly = seedToken(familyId, ["pocket_money:write", "family:read"]);
    const assistant = seedToken(familyId, ["pocket_money:manage", "pocket_money:write"], "claude-ledger-assistant");
    const body = (entries: unknown[], extra: Record<string, unknown> = {}) => ({ accounts: [{ account_id: account, entries }], ...extra });
    const count = () => psql(`SELECT count(*) FROM pocket_money_transactions WHERE account_id=${sqlLit(account)}`);
    const balance = () => psql(`SELECT balance_cents FROM pocket_money_accounts WHERE id=${sqlLit(account)}`);

    // No token, a wrong token, a token that may only ask for bookings, and
    // an assistant's token even with manage on its row: the same 401.
    expect((await push(request, null, body([entry()]))).status()).toBe(401);
    expect((await push(request, "kbi_not-a-real-token", body([entry()]))).status()).toBe(401);
    expect((await push(request, writeOnly, body([entry()]))).status()).toBe(401);
    expect((await push(request, assistant, body([entry()]))).status()).toBe(401);
    expect(count()).toBe("0");

    // Something booked on the board first: the sync never touches it.
    psql(`SELECT book_pocket_money(${sqlLit(familyId)}, ${sqlLit(account)}, 400, 'manual_deposit', 'board')`);

    // A dry run writes nothing; the real push books.
    const ledger = [
      entry({ entry_id: 1, amount_cents: 1000, note: "opening", entry_date: "2026-11-01" }),
      entry({ entry_id: 2, amount_cents: -250, note: "candy", entry_date: "2026-11-03" }),
    ];
    const dry = await push(request, token, body(ledger, { dry_run: true }));
    expect(dry.status()).toBe(200);
    expect(await dry.json()).toMatchObject({ dry_run: true, inserted: 2, balances: { [account]: 1150 } });
    expect(count()).toBe("1");
    const first = await push(request, token, body(ledger));
    expect(await first.json()).toMatchObject({ dry_run: false, adopted: 0, inserted: 2, updated: 0, deleted: 0, balances: { [account]: 1150 } });
    expect(balance()).toBe("1150");
    expect(psql(`SELECT count(*) FROM integration_sync_runs WHERE family_id=${sqlLit(familyId)} AND kind='ledger'`)).toBe("1");

    // The same push again changes nothing.
    expect(await (await push(request, token, body(ledger))).json()).toMatchObject({ inserted: 0, updated: 0, deleted: 0, unchanged: 2 });

    // Emptying the account is refused without the flag, and nothing moves.
    const empty = await push(request, token, body([]));
    expect(empty.status()).toBe(409);
    expect(await empty.json()).toMatchObject({ code: "conflict", reason: "mass_delete" });
    expect(balance()).toBe("1150");

    // An edit and a removal; the board's 400 stays.
    const edited = await push(request, token, body([
      entry({ entry_id: 1, amount_cents: 1200, note: "opening, corrected", entry_date: "2026-11-01" }),
    ]));
    expect(await edited.json()).toMatchObject({ updated: 1, deleted: 1, balances: { [account]: 1600 } });
    expect(psql(`SELECT string_agg(amount_cents::text || ':' || coalesce(note, ''), ',' ORDER BY amount_cents) FROM pocket_money_transactions WHERE account_id=${sqlLit(account)}`))
      .toBe("400:board,1200:opening, corrected");

    // Another family's account is refused, and nothing moves.
    await withFamily(page, "ledgersync-other", async (otherFamily) => {
      const foreignAccount = seedChild(otherFamily, "Other Kid");
      const refused = await push(request, token, { accounts: [{ account_id: foreignAccount, entries: [entry()] }] });
      expect(refused.status()).toBe(400);
      expect(await refused.json()).toMatchObject({ code: "invalid_request", reason: "unknown_account" });
      expect(psql(`SELECT count(*) FROM pocket_money_transactions WHERE account_id=${sqlLit(foreignAccount)}`)).toBe("0");
    });
  });
});
