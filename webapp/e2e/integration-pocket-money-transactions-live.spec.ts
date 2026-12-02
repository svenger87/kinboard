import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { execFileSync } from "child_process";
import { createThrowawayFamily, deleteThrowawayFamily } from "./throwaway-family";
import { dbContainer } from "./whole-database";
import { generateIntegrationToken } from "../src/lib/integration-auth";

/**
 * Pocket-money transactions over HTTP, against a stack: a hand-made token
 * with `pocket_money:manage` books an entry directly — backdated, with its
 * note — reads it back, and removes it again with the money restored,
 * while read scopes only read, `pocket_money:write` (the assistant's
 * asking scope) cannot book directly, an assistant's token never gets
 * `manage`, and another family's token sees nothing.
 * The shaping and the refusals are unit territory
 * (integration-pocket-money-transactions.spec.ts); this is the wiring
 * proof, in families of its own.
 *
 * One framework behaviour is pinned as-is: a token without the scope
 * answers the same 401 as no token at all — requireIntegrationAuth does
 * not distinguish them, deliberately (lib/integration-auth.ts).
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

/** A child with a pocket-money account in the family. */
function seedChild(familyId: string, name: string): { personId: string; accountId: string } {
  const personId = psql(
    `INSERT INTO people (family_id, name, is_child) VALUES (${sqlLit(familyId)}, ${sqlLit(name)}, true) RETURNING id`,
  );
  const accountId = psql(
    `INSERT INTO pocket_money_accounts (family_id, person_id, currency) VALUES (${sqlLit(familyId)}, ${sqlLit(personId)}, 'USD') RETURNING id`,
  );
  return { personId, accountId };
}

/** A hand-created integration token, as Settings would mint it; returns the plaintext. */
function seedToken(familyId: string, scopes: string[], oauthClient?: string): string {
  const { token, hash } = generateIntegrationToken();
  psql(
    `INSERT INTO integration_tokens (family_id, name, token_hash, scopes, oauth_client_id) VALUES (${sqlLit(familyId)}, 'e2e pocket-money transactions', ${sqlLit(hash)}, ARRAY[${scopes.map(sqlLit).join(",")}], ${oauthClient ? sqlLit(oauthClient) : "NULL"})`,
  );
  return token;
}

const TX = "/api/integration/v1/pocket-money/transactions";

interface TxView {
  id: string; person_id: string; amount: number; type: string; entry_date: string; note: string | null;
}

async function listTx(request: APIRequestContext, token: string, query = ""): Promise<TxView[]> {
  const res = await request.get(`${TX}${query}`, { headers: { authorization: `Bearer ${token}` } });
  expect(res.status()).toBe(200);
  return (await res.json()).transactions as TxView[];
}

async function balanceOf(request: APIRequestContext, token: string, personId: string): Promise<number> {
  const res = await request.get("/api/integration/v1/pocket-money", {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(res.status()).toBe(200);
  const accounts = (await res.json()).accounts as { person_id: string; balance: number }[];
  return accounts.find((a) => a.person_id === personId)?.balance ?? Number.NaN;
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

test("a backdated entry round-trips: book it, read it back, remove it", async ({ page, request }) => {
  test.setTimeout(120_000);
  await withFamily(page, "pmtx", async (familyId) => {
    const { personId } = seedChild(familyId, "Tx Kid");
    const rw = seedToken(familyId, ["pocket_money:read", "pocket_money:manage"]);
    const readOnly = seedToken(familyId, ["pocket_money:read"]);
    const familyRead = seedToken(familyId, ["family:read"]);
    const unrelated = seedToken(familyId, ["notes:read"]);
    const asking = seedToken(familyId, ["pocket_money:read", "pocket_money:write"]);
    const assistant = seedToken(familyId, ["pocket_money:read", "pocket_money:manage"], "e2e-assistant-client");

    // Reading without a token, or with an unrelated scope: the same 401.
    expect((await request.get(TX)).status()).toBe(401);
    expect((await request.get(TX, { headers: { authorization: `Bearer ${unrelated}` } })).status()).toBe(401);

    // The read scopes cannot write.
    const refused = await request.post(TX, {
      headers: { authorization: `Bearer ${readOnly}`, "idempotency-key": "e2e-pmtx-refused" },
      data: { person_id: personId, amount: 1, type: "deposit" },
    });
    expect(refused.status()).toBe(401);
    // Neither can the assistant's asking scope, nor an assistant token that
    // somehow carries manage: it is stripped when the token is read.
    for (const token of [asking, assistant]) {
      const res = await request.post(TX, {
        headers: { authorization: `Bearer ${token}`, "idempotency-key": "e2e-pmtx-refused" },
        data: { person_id: personId, amount: 1, type: "deposit" },
      });
      expect(res.status()).toBe(401);
    }

    // A date after the family's today is refused, and nothing is booked.
    const future = await request.post(TX, {
      headers: { authorization: `Bearer ${rw}`, "idempotency-key": "e2e-pmtx-future" },
      data: { person_id: personId, amount: 1, type: "deposit", entry_date: "2099-01-01" },
    });
    expect(future.status()).toBe(400);

    // A create without an Idempotency-Key is a 400 before anything runs.
    const keyless = await request.post(TX, {
      headers: { authorization: `Bearer ${rw}` },
      data: { person_id: personId, amount: 12.5, type: "deposit", note: "retro pay", entry_date: "2026-11-02" },
    });
    expect(keyless.status()).toBe(400);

    // Book a backdated deposit.
    const created = await request.post(TX, {
      headers: { authorization: `Bearer ${rw}`, "idempotency-key": "e2e-pmtx-deposit-1" },
      data: { person_id: personId, amount: 12.5, type: "deposit", note: "retro pay", entry_date: "2026-11-02" },
    });
    expect(created.status()).toBe(201);
    const createdBody = await created.json();
    const tx = createdBody.transaction as TxView;
    expect(tx.person_id).toBe(personId);
    expect(tx.amount).toBe(12.5);
    expect(tx.type).toBe("manual_deposit");
    expect(tx.entry_date).toBe("2026-11-02");
    expect(tx.note).toBe("retro pay");
    expect(createdBody.balance).toBe(12.5);

    // The same key with the same body answers the same entry, and books nothing twice.
    const replay = await request.post(TX, {
      headers: { authorization: `Bearer ${rw}`, "idempotency-key": "e2e-pmtx-deposit-1" },
      data: { person_id: personId, amount: 12.5, type: "deposit", note: "retro pay", entry_date: "2026-11-02" },
    });
    expect(replay.status()).toBe(201);
    expect(replay.headers()["idempotent-replay"]).toBe("true");
    expect(((await replay.json()).transaction as TxView).id).toBe(tx.id);
    expect(await listTx(request, rw)).toHaveLength(1);

    // Read back: the dedicated scope and family:read both see it, with its date and note.
    for (const token of [rw, readOnly, familyRead]) {
      const entries = await listTx(request, token);
      expect(entries.map((e) => e.id)).toContain(tx.id);
      expect(entries.find((e) => e.id === tx.id)?.entry_date).toBe("2026-11-02");
    }
    // Filters: by person, and by a date range that includes — and one that excludes — the entry.
    expect(await listTx(request, rw, `?person_id=${personId}`)).toHaveLength(1);
    expect(await listTx(request, rw, "?from=2026-11-01&to=2026-11-30")).toHaveLength(1);
    expect(await listTx(request, rw, "?to=2026-11-01")).toHaveLength(0);
    expect(await balanceOf(request, rw, personId)).toBe(12.5);

    // A withdrawal books against it.
    const withdrawn = await request.post(TX, {
      headers: { authorization: `Bearer ${rw}`, "idempotency-key": "e2e-pmtx-withdrawal-1" },
      data: { person_id: personId, amount: 2.5, type: "withdrawal" },
    });
    expect(withdrawn.status()).toBe(201);
    const withdrawalTx = (await withdrawn.json()).transaction as TxView;
    expect(withdrawalTx.amount).toBe(-2.5);
    expect(await balanceOf(request, rw, personId)).toBe(10);

    // Removing the withdrawal restores the balance; removing the deposit empties the account.
    const removedWithdrawal = await request.delete(`${TX}/${withdrawalTx.id}`, {
      headers: { authorization: `Bearer ${rw}` },
    });
    expect(removedWithdrawal.status()).toBe(200);
    expect((await removedWithdrawal.json()).balance).toBe(12.5);
    expect(await balanceOf(request, rw, personId)).toBe(12.5);

    const removedDeposit = await request.delete(`${TX}/${tx.id}`, {
      headers: { authorization: `Bearer ${rw}` },
    });
    expect(removedDeposit.status()).toBe(200);
    expect((await removedDeposit.json()).balance).toBe(0);
    expect(await listTx(request, rw)).toHaveLength(0);
    expect(await balanceOf(request, rw, personId)).toBe(0);

    // The allowance the server books is not a hand booking: it stays.
    psql(`SELECT book_pocket_money(${sqlLit(familyId)}, (SELECT id FROM pocket_money_accounts WHERE person_id = ${sqlLit(personId)}), 300, 'allowance', 'weekly')`);
    const allowance = (await listTx(request, rw)).find((e) => e.type === "allowance");
    const kept = await request.delete(`${TX}/${allowance?.id}`, { headers: { authorization: `Bearer ${rw}` } });
    expect(kept.status()).toBe(409);
    expect((await kept.json()).reason).toBe("not_reversible");
    expect(await balanceOf(request, rw, personId)).toBe(3);

    // A second delete of the same entry is a 404, and the read scope cannot delete at all.
    expect((await request.delete(`${TX}/${tx.id}`, { headers: { authorization: `Bearer ${rw}` } })).status()).toBe(404);
    expect((await request.delete(`${TX}/${tx.id}`, { headers: { authorization: `Bearer ${readOnly}` } })).status()).toBe(401);
  });
});

test("another family's token neither sees nor removes the entry", async ({ page, request }) => {
  test.setTimeout(120_000);
  await withFamily(page, "pmtx-a", async (familyA) => {
    const { personId } = seedChild(familyA, "A Kid");
    const tokenA = seedToken(familyA, ["pocket_money:read", "pocket_money:manage"]);
    const created = await request.post(TX, {
      headers: { authorization: `Bearer ${tokenA}`, "idempotency-key": "e2e-pmtx-cross-1" },
      data: { person_id: personId, amount: 7, type: "deposit", note: "a only" },
    });
    expect(created.status()).toBe(201);
    const tx = (await created.json()).transaction as TxView;

    await withFamily(page, "pmtx-b", async (familyB) => {
      seedChild(familyB, "B Kid");
      const tokenB = seedToken(familyB, ["pocket_money:read", "pocket_money:manage"]);

      // B's list is its own: empty, and A's entry is not in it.
      const entriesB = await listTx(request, tokenB);
      expect(entriesB.map((e) => e.id)).not.toContain(tx.id);
      expect(entriesB).toHaveLength(0);

      // B removing A's entry is a 404 — existence never leaks — and A's entry survives.
      const removed = await request.delete(`${TX}/${tx.id}`, {
        headers: { authorization: `Bearer ${tokenB}` },
      });
      expect(removed.status()).toBe(404);
      expect((await listTx(request, tokenA)).map((e) => e.id)).toContain(tx.id);
    });
  });
});
