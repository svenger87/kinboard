import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { execFileSync } from "child_process";
import { createThrowawayFamily, deleteThrowawayFamily } from "./throwaway-family";
import { dbContainer } from "./whole-database";
import { generateIntegrationToken } from "../src/lib/integration-auth";

/**
 * PUT /api/integration/v1/lists/shopping over HTTP, against a stack: the
 * token in the database authenticates (or does not), the push reconciles
 * real rows in shopping_items, a repeat is a no-op, and another family's
 * list is never touched. The rules themselves are faked-store territory
 * (integration-shopping-sync.spec.ts); this is the wiring proof, in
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

test("the shopping push reconciles over HTTP, and only for its own family", async ({ page, request }) => {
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

      // Rows already on the list are taken over, not duplicated: the tick
      // lands on the apple row, and the pear row is renamed in place to
      // the bread the push names at its position.
      seedItem(familyId, "sync pear", false, "2026-11-02T00:00:00Z");
      seedItem(familyId, "sync apple", false, "2026-11-01T00:00:00Z");
      const first = await put(request, token, push([item("sync apple", true), item("sync bread")]));
      expect(first.status()).toBe(200);
      expect(await first.json()).toMatchObject({ inserted: 0, deleted: 0, total: 2 });
      expect(board(familyId)).toBe("sync apple|true\nsync bread|false");

      // The same push again is a no-op — counts and timestamps alike.
      const stamps = psql(
        `SELECT id || '|' || created_at FROM shopping_items WHERE family_id = ${sqlLit(familyId)} ORDER BY id`,
      );
      const again = await put(request, token, push([item("sync apple", true), item("sync bread")]));
      expect(await again.json()).toMatchObject({ adopted: 0, inserted: 0, updated: 0, deleted: 0 });
      expect(psql(
        `SELECT id || '|' || created_at FROM shopping_items WHERE family_id = ${sqlLit(familyId)} ORDER BY id`,
      )).toBe(stamps);

      // An insert, then a removal.
      const grown = await put(request, token, push([item("sync apple", true), item("sync bread"), item("sync coffee")]));
      expect(await grown.json()).toMatchObject({ inserted: 1, deleted: 0, total: 3 });
      const shrunk = await put(request, token, push([item("sync apple", true)]));
      expect(await shrunk.json()).toMatchObject({ inserted: 0, deleted: 2, total: 1 });
      expect(board(familyId)).toBe("sync apple|true");

      // The other family's list never moved.
      expect(board(otherFamily)).toBe("sync foreign|false");
      expect(psql(`SELECT count(*) FROM shopping_items WHERE id = ${sqlLit(foreign)}`)).toBe("1");
    });
  });
});
