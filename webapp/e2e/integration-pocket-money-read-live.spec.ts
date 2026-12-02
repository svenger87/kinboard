import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { execFileSync } from "child_process";
import { createThrowawayFamily, deleteThrowawayFamily } from "./throwaway-family";
import { dbContainer } from "./whole-database";
import { generateIntegrationToken } from "../src/lib/integration-auth";

/**
 * GET /api/integration/v1/pocket-money over HTTP, against a stack: the
 * dedicated `pocket_money:read` scope reads the children's accounts on its
 * own, `family:read` keeps working as before, and neither an unrelated
 * scope nor the read scope itself can write. The account shaping itself is
 * unit territory (integration-pocket-money.spec.ts); this is the wiring
 * proof for the scope, in a family of its own.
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

/** A child with a pocket-money account in the family; returns the account id. */
function seedChild(familyId: string, name: string): string {
  const personId = psql(
    `INSERT INTO people (family_id, name, is_child) VALUES (${sqlLit(familyId)}, ${sqlLit(name)}, true) RETURNING id`,
  );
  return psql(
    `INSERT INTO pocket_money_accounts (family_id, person_id, currency) VALUES (${sqlLit(familyId)}, ${sqlLit(personId)}, 'USD') RETURNING id`,
  );
}

/** A hand-created integration token, as Settings would mint it; returns the plaintext. */
function seedToken(familyId: string, scopes: string[]): string {
  const { token, hash } = generateIntegrationToken();
  psql(
    `INSERT INTO integration_tokens (family_id, name, token_hash, scopes) VALUES (${sqlLit(familyId)}, 'e2e pocket-money read', ${sqlLit(hash)}, ARRAY[${scopes.map(sqlLit).join(",")}])`,
  );
  return token;
}

function get(request: APIRequestContext, token: string | null) {
  return request.get("/api/integration/v1/pocket-money", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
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

test("pocket_money:read reads on its own, family:read still reads, and neither writes", async ({ page, request }) => {
  test.setTimeout(120_000);
  await withFamily(page, "pmread", async (familyId) => {
    seedChild(familyId, "Read Kid");
    const readScope = seedToken(familyId, ["pocket_money:read"]);
    const familyRead = seedToken(familyId, ["family:read"]);
    const unrelated = seedToken(familyId, ["notes:read"]);

    // No token and an unrelated scope answer the same 401.
    expect((await get(request, null)).status()).toBe(401);
    expect((await get(request, unrelated)).status()).toBe(401);

    // The dedicated scope reads the accounts on its own.
    const scoped = await get(request, readScope);
    expect(scoped.status()).toBe(200);
    const accounts = (await scoped.json()).accounts as { name: string }[];
    expect(accounts.map((a) => a.name)).toContain("Read Kid");

    // family:read keeps working, unchanged.
    const broad = await get(request, familyRead);
    expect(broad.status()).toBe(200);
    expect(((await broad.json()).accounts as { name: string }[]).map((a) => a.name)).toContain("Read Kid");

    // The read scope is not a write scope: bookings refuse it with the
    // same 401 as any other missing scope.
    const booking = await request.post("/api/integration/v1/pocket-money/bookings", {
      headers: { authorization: `Bearer ${readScope}`, "idempotency-key": "e2e-pmread-1" },
      data: { person_id: "00000000-0000-0000-0000-000000000000", amount: 1, type: "deposit" },
    });
    expect(booking.status()).toBe(401);
  });
});
