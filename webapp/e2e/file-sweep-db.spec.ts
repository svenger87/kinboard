import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { dbContainer, SKIP_WITHOUT_DATABASE } from "./whole-database";
import { BASELINE_FILE, SWEEP_GRACE_MS, sweepStoredFiles } from "../src/lib/files/sweep";

/**
 * The stored-file sweep against a real database (#705): rows of every kind
 * that can show a stored picture, in the bin, purged, shared, replaced and
 * put back -- and exactly which files of a throwaway files folder remain
 * each time.
 *
 * migrations/122_stored_file_references.sql is applied before the tests
 * (CREATE OR REPLACE, read-only: it changes nothing any other spec reads).
 * The files folder holds only this spec's families' files, so whatever the
 * rest of the database names cannot make a result here right by accident.
 */

function psql(sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-v", "ON_ERROR_STOP=1"],
    { encoding: "utf8", input: sql },
  ).trim();
}

async function references(): Promise<unknown> {
  return JSON.parse(psql("SELECT array_to_json(public.stored_file_references());"));
}

test.skip(SKIP_WITHOUT_DATABASE, "no database container reachable, and no FAMILY_CODE promising a stack");
test.describe.configure({ mode: "serial" });

const LATER = Date.now() + 2 * SWEEP_GRACE_MS;
const families: string[] = [];
let root: string;

test.beforeAll(() => {
  execFileSync("bash", ["-c", `docker exec -i ${dbContainer()} psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 < webapp/docker/migrations/122_stored_file_references.sql`], {
    cwd: process.cwd().replace(/\/webapp$/, ""),
    stdio: ["ignore", "pipe", "pipe"],
  });
});

test.beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "file-sweep-db-"));
  // Past the first run: what the sweep removes from now on is the point here.
  writeFileSync(path.join(root, BASELINE_FILE), JSON.stringify({ files: [] }));
});

test.afterEach(() => rmSync(root, { recursive: true, force: true }));

test.afterAll(() => {
  for (const id of families) psql(`SELECT public.delete_family('${id}');`);
});

function makeFamily(): string {
  const id = psql(`INSERT INTO families (name, join_code) VALUES ('file-sweep-test', 'FS' || upper(substr(md5(random()::text), 1, 8))) RETURNING id;`);
  families.push(id);
  return id;
}

/** A stored file, and the URL a row holds for it. */
function stored(bucket: string, key: string): { file: string; url: string } {
  const file = path.join(root, bucket, ...key.split("/"));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "x");
  return { file, url: `/storage/v1/object/public/${bucket}/${encodeURI(key)}` };
}

const sweep = () => sweepStoredFiles({ root, fetchReferences: references, now: LATER });

test("binned rows keep their pictures until purged; deleted rows that are not binned lose them", async () => {
  const fam = makeFamily();
  const live = stored("recipe-images", `${fam}/live.webp`);
  const binned = stored("recipe-images", `${fam}/binned.webp`);
  const purged = stored("recipe-images", `${fam}/purged.webp`);
  const shop = stored("shopping-images", `${fam}/gone.webp`);
  const device = stored("device-images", `${fam}/gone.webp`);
  const goal = stored("goal-images", `${fam}/binned goal.webp`);
  const photo = stored("family-photos", `${fam}/p.jpg`);
  const thumb = stored("family-photos", `${fam}/p-thumb.webp`);
  const orphanPhoto = stored("family-photos", `${fam}/orphan.jpg`);
  const avatar = stored("recipe-images", `${fam}/in-a-note.webp`);

  const person = psql(`INSERT INTO people (family_id, name) VALUES ('${fam}', 'Mira') RETURNING id;`);
  const account = psql(`INSERT INTO pocket_money_accounts (family_id, person_id) VALUES ('${fam}', '${person}') RETURNING id;`);
  const goalId = psql(`INSERT INTO pocket_money_goals (account_id, name, target_amount_cents, image_url) VALUES ('${account}', 'Bike', 100, '${goal.url}') RETURNING id;`);
  psql(`INSERT INTO recipes (family_id, title, image_url) VALUES ('${fam}', 'live', '${live.url}');`);
  const binnedId = psql(`INSERT INTO recipes (family_id, title, image_url) VALUES ('${fam}', 'binned', '${binned.url}') RETURNING id;`);
  const purgedId = psql(`INSERT INTO recipes (family_id, title, image_url) VALUES ('${fam}', 'purged', '${purged.url}') RETURNING id;`);
  const shopId = psql(`INSERT INTO shopping_items (family_id, name, image_url) VALUES ('${fam}', 'Milch', '${shop.url}') RETURNING id;`);
  // Where the kept copy came from (093) is a record, not a picture shown.
  psql(`INSERT INTO kept_images (family_id, local_url, source_url) VALUES ('${fam}', '${shop.url}', 'https://example.org/milch.jpg');`);
  const deviceId = psql(`INSERT INTO catalogue_items (family_id, kind, entity_id, name, image_url) VALUES ('${fam}', 'ha_entity', 'light.lamp', 'Lamp', '${device.url}') RETURNING id;`);
  psql(`INSERT INTO family_photos (family_id, mime_type, byte_size, storage_path, thumbnail_path) VALUES ('${fam}', 'image/jpeg', 1, '${fam}/p.jpg', '${fam}/p-thumb.webp');`);
  // A URL inside free text counts as much as one in an image column.
  psql(`INSERT INTO notes (family_id, content) VALUES ('${fam}', 'see ![x](${avatar.url}) here');`);

  // Bin a recipe and the goal; delete and purge another; delete the
  // shopping item and the device (not recyclable: gone at once).
  psql(`DELETE FROM recipes WHERE id IN ('${binnedId}', '${purgedId}'); DELETE FROM pocket_money_goals WHERE id = '${goalId}';`);
  expect(psql(`SELECT count(*) FROM recipes WHERE id = '${binnedId}' AND deleted_at IS NOT NULL;`)).toBe("1");
  psql(`SELECT public.purge_deleted('recipes', '${purgedId}');`);
  psql(`DELETE FROM shopping_items WHERE id = '${shopId}'; DELETE FROM catalogue_items WHERE id = '${deviceId}';`);

  expect(await sweep()).toMatchObject({ removed: 4 });
  const remaining = (f: { file: string }) => existsSync(f.file);
  expect({
    live: remaining(live), binned: remaining(binned), purged: remaining(purged), shop: remaining(shop),
    device: remaining(device), goal: remaining(goal), photo: remaining(photo), thumb: remaining(thumb),
    orphanPhoto: remaining(orphanPhoto), note: remaining(avatar),
  }).toEqual({
    live: true, binned: true, purged: false, shop: false,
    device: false, goal: true, photo: true, thumb: true,
    orphanPhoto: false, note: true,
  });

  // The binned recipe is restored, the goal purged: one more goes.
  psql(`UPDATE recipes SET deleted_at = NULL WHERE id = '${binnedId}'; SELECT public.purge_deleted('pocket_money_goals', '${goalId}');`);
  expect(await sweep()).toMatchObject({ removed: 1 });
  expect([remaining(binned), remaining(goal)]).toEqual([true, false]);

  // Twice is once.
  expect(await sweep()).toMatchObject({ removed: 0 });
});

test("a copy shared by several rows stays until the last one lets go", async () => {
  const fam = makeFamily();
  const shared = stored("shopping-images", `${fam}/milch.webp`);
  const a = psql(`INSERT INTO shopping_items (family_id, name, image_url) VALUES ('${fam}', 'Milch', '${shared.url}') RETURNING id;`);
  const b = psql(`INSERT INTO shopping_items (family_id, name, image_url) VALUES ('${fam}', 'Milch', '${shared.url}') RETURNING id;`);
  psql(`INSERT INTO item_catalog (family_id, name, name_normalized, image_url) VALUES ('${fam}', 'Milch', 'milch', '${shared.url}');`);

  psql(`DELETE FROM shopping_items WHERE id IN ('${a}', '${b}');`);
  await sweep();
  expect(existsSync(shared.file), "the catalogue entry still shows it").toBe(true);

  psql(`DELETE FROM item_catalog WHERE family_id = '${fam}';`);
  await sweep();
  expect(existsSync(shared.file)).toBe(false);
});

test("a replaced picture goes; one put back before the sweep stays", async () => {
  const fam = makeFamily();
  const first = stored("recipe-images", `${fam}/first.webp`);
  const second = stored("recipe-images", `${fam}/second.webp`);
  const third = stored("recipe-images", `${fam}/third.webp`);
  const id = psql(`INSERT INTO recipes (family_id, title, image_url) VALUES ('${fam}', 'r', '${first.url}') RETURNING id;`);
  psql(`UPDATE recipes SET image_url = '${second.url}' WHERE id = '${id}'; UPDATE recipes SET image_url = '${first.url}' WHERE id = '${id}';`);
  psql(`UPDATE recipes SET image_url = '${third.url}' WHERE id = '${id}';`);
  // An undo puts the first back before the night comes.
  psql(`UPDATE recipes SET image_url = '${first.url}' WHERE id = '${id}';`);
  await sweep();
  expect([existsSync(first.file), existsSync(second.file), existsSync(third.file)]).toEqual([true, false, false]);
});

test("the function is the service role's only", () => {
  const acl = psql(`SELECT array_to_string(proacl, ',') FROM pg_proc WHERE proname = 'stored_file_references';`);
  expect(acl).toContain("service_role=X");
  expect(acl).not.toMatch(/(^|,)=X/);
  expect(acl).not.toMatch(/(anon|authenticated)=X/);
});
