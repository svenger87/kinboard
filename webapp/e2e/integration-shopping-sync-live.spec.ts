import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { execFileSync } from "child_process";
import { createThrowawayFamily, deleteThrowawayFamily } from "./throwaway-family";
import { dbContainer } from "./whole-database";
import { generateIntegrationToken } from "../src/lib/integration-auth";

/**
 * PUT /api/integration/v1/lists/shopping over HTTP, against a stack: the
 * token in the database authenticates (or does not), the push reconciles
 * real rows in shopping_items, a repeat is a no-op, and another family's
 * list is never touched. The rules themselves are the SQL function's
 * (integration-sync-db.spec.ts); this is the wiring proof, in
 * families of its own.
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

/** A hand-created integration token, as Settings would mint it; returns the plaintext. */
function seedToken(familyId: string, scopes: string[]): string {
  const { token, hash } = generateIntegrationToken();
  psql(
    `INSERT INTO integration_tokens (family_id, name, token_hash, scopes) VALUES (${sqlLit(familyId)}, 'e2e shopping sync', ${sqlLit(hash)}, ARRAY[${scopes.map(sqlLit).join(",")}])`,
  );
  return token;
}

function seedItem(familyId: string, name: string, checked: boolean, createdAt: string): string {
  return psql(
    `INSERT INTO shopping_items (family_id, name, checked, created_at) VALUES (${sqlLit(familyId)}, ${sqlLit(name)}, ${checked}, ${sqlLit(createdAt)}) RETURNING id`,
  );
}

function board(familyId: string): string {
  return psql(
    `SELECT name || '|' || checked::text FROM shopping_items WHERE family_id = ${sqlLit(familyId)} ORDER BY created_at DESC`,
  );
}

function put(request: APIRequestContext, token: string | null, body: unknown) {
  return request.put("/api/integration/v1/lists/shopping", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    data: body as Record<string, unknown>,
  });
}

const item = (name: string, checked = false) => ({ name, checked });
const push = (items: unknown[]) => ({ items });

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

test("the shopping push reconciles over HTTP, only its own items, and only for its own family", async ({ page, request }) => {
  test.setTimeout(120_000);
  await withFamily(page, "shopsync", async (familyId) => {
    const token = seedToken(familyId, ["shopping:write"]);
    const readOnly = seedToken(familyId, ["family:read"]);

    await withFamily(page, "shopsync-other", async (otherFamily) => {
      const foreign = seedItem(otherFamily, "sync foreign", false, "2026-11-01T00:00:00Z");

      // No token, a wrong token, and a token without the scope all answer
      // the same 401 — the framework does not say which it was.
      expect((await put(request, null, push([item("sync milk")]))).status()).toBe(401);
      expect((await put(request, "kbi_not-a-real-token", push([item("sync milk")]))).status()).toBe(401);
      expect((await put(request, readOnly, push([item("sync milk")]))).status()).toBe(401);
      expect(board(familyId)).toBe("");

      // Items already on the board are someone else's: a push adds its own
      // beside them and never renames, ticks or removes them.
      seedItem(familyId, "sync pear", false, "2026-11-02T00:00:00Z");
      seedItem(familyId, "sync apple", false, "2026-11-01T00:00:00Z");
      const first = await put(request, token, push([item("sync apple", true), item("sync bread")]));
      expect(first.status()).toBe(200);
      expect(await first.json()).toMatchObject({ inserted: 2, adopted: 0, deleted: 0, total: 2, source: "integration" });
      expect(board(familyId).split("\n").sort()).toEqual(["sync apple|false", "sync apple|true", "sync bread|false", "sync pear|false"]);

      // The same push again changes nothing — counts and timestamps alike.
      const stamps = psql(
        `SELECT id || '|' || created_at FROM shopping_items WHERE family_id = ${sqlLit(familyId)} ORDER BY id`,
      );
      const again = await put(request, token, push([item("sync apple", true), item("sync bread")]));
      expect(await again.json()).toMatchObject({ adopted: 0, inserted: 0, updated: 0, deleted: 0, unchanged: 2 });
      expect(psql(
        `SELECT id || '|' || created_at FROM shopping_items WHERE family_id = ${sqlLit(familyId)} ORDER BY id`,
      )).toBe(stamps);

      // A dry run writes nothing; an empty push removes only its own two.
      const dry = await put(request, token, { items: [], dry_run: true });
      expect(await dry.json()).toMatchObject({ dry_run: true, deleted: 2 });
      expect(board(familyId).split("\n")).toHaveLength(4);
      const emptied = await put(request, token, push([]));
      expect(await emptied.json()).toMatchObject({ deleted: 2, owned: 0 });
      expect(board(familyId).split("\n").sort()).toEqual(["sync apple|false", "sync pear|false"]);

      // The other family's list never moved.
      expect(board(otherFamily)).toBe("sync foreign|false");
      expect(psql(`SELECT count(*) FROM shopping_items WHERE id = ${sqlLit(foreign)}`)).toBe("1");
    });
  });
});
