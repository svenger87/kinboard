import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { dbContainer, SKIP_WITHOUT_DATABASE } from "./whole-database";
import { CANDIDATE_WAIT_MS, STATE_FILE, SWEEP_GRACE_MS, noteDeletedFamily, removeFamilyFiles, sweepStoredFiles, type SweepResult } from "../src/lib/files/sweep";
import { PRIVATE_BUCKETS, PUBLIC_BUCKETS } from "../src/lib/files/store";
import { isReferenced, referenceAnswer } from "../src/lib/files/references";

/**
 * The stored-file sweep against a real database (#705): rows of every kind
 * that can show a stored picture, in the bin, purged, shared, replaced, put
 * back, named in every shape a URL takes in text, and a family deleted next
 * to another one -- and exactly which files of a throwaway files folder
 * remain each time.
 *
 * migrations/122_stored_file_references.sql and 123_stored_file_family_ids.sql
 * are applied before the tests (CREATE OR REPLACE, read-only: they change
 * nothing any other spec reads).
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
  return JSON.parse(psql("SELECT public.stored_file_references();"));
}

test.skip(SKIP_WITHOUT_DATABASE, "no database container reachable, and no FAMILY_CODE promising a stack");
test.describe.configure({ mode: "serial" });

const families: string[] = [];
const devices: string[] = [];
let root: string;
let clock = Date.now() + 2 * SWEEP_GRACE_MS;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

test.beforeAll(() => {
  for (const file of ["122_stored_file_references.sql", "123_stored_file_family_ids.sql"]) {
    execFileSync("bash", ["-c", `docker exec -i ${dbContainer()} psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 < webapp/docker/migrations/${file}`], {
      cwd: process.cwd().replace(/\/webapp$/, ""),
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
});

test.beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "file-sweep-db-"));
  // Recorded long ago: every file made here is the sweep's to judge.
  writeFileSync(path.join(root, STATE_FILE), JSON.stringify({ recorded_at: "2020-01-01T00:00:00.000Z", candidates: {} }));
});

test.afterEach(() => rmSync(root, { recursive: true, force: true }));

test.afterAll(() => {
  for (const hw of devices) psql(`DELETE FROM devices WHERE hardware_id = '${hw}';`);
  for (const id of families) psql(`SELECT public.delete_family('${id}');`);
});

function makeFamily(): string {
  const id = psql(`INSERT INTO families (name, join_code) VALUES ('file-sweep-test', 'FS' || upper(substr(md5(random()::text), 1, 8))) RETURNING id;`);
  families.push(id);
  return id;
}

/** A stored file, and the URL a row holds for it. */
function stored(bucket: string, key: string): { file: string; url: string; name: string } {
  const file = path.join(root, bucket, ...key.split("/"));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "x");
  return { file, url: `/storage/v1/object/public/${bucket}/${encodeURI(key)}`, name: `${bucket}/${key}` };
}

/** One nightly run, a day after the last. */
const night = () => sweepStoredFiles({ root, fetchReferences: references, now: (clock += CANDIDATE_WAIT_MS) });

/** Two nights: one to write a file down, one to remove it. `removed` counts both. */
async function sweep(): Promise<SweepResult> {
  const first = await night();
  const second = await night();
  return { ...second, removed: first.removed + second.removed };
}

const remaining = (f: { file: string }) => existsSync(f.file);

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
  const inNote = stored("recipe-images", `${fam}/in-a-note.webp`);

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
  psql(`INSERT INTO notes (family_id, content) VALUES ('${fam}', 'see ![x](${inNote.url}) here');`);

  // Bin a recipe and the goal; delete and purge another; delete the
  // shopping item and the device (not recyclable: gone at once).
  psql(`DELETE FROM recipes WHERE id IN ('${binnedId}', '${purgedId}'); DELETE FROM pocket_money_goals WHERE id = '${goalId}';`);
  expect(psql(`SELECT count(*) FROM recipes WHERE id = '${binnedId}' AND deleted_at IS NOT NULL;`)).toBe("1");
  psql(`SELECT public.purge_deleted('recipes', '${purgedId}');`);
  psql(`DELETE FROM shopping_items WHERE id = '${shopId}'; DELETE FROM catalogue_items WHERE id = '${deviceId}';`);

  // The first night only writes them down.
  expect(await night()).toMatchObject({ removed: 0, waiting: 4 });
  expect(await night()).toMatchObject({ removed: 4 });
  expect({
    live: remaining(live), binned: remaining(binned), purged: remaining(purged), shop: remaining(shop),
    device: remaining(device), goal: remaining(goal), photo: remaining(photo), thumb: remaining(thumb),
    orphanPhoto: remaining(orphanPhoto), note: remaining(inNote),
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
  expect(remaining(shared), "the catalogue entry still shows it").toBe(true);

  psql(`DELETE FROM item_catalog WHERE family_id = '${fam}';`);
  await sweep();
  expect(remaining(shared)).toBe(false);
});

test("a picture let go and taken back within a day stays: undo, an offline create replayed", async () => {
  const fam = makeFamily();
  const pic = stored("shopping-images", `${fam}/brot.webp`);
  const id = psql(`INSERT INTO shopping_items (family_id, name, image_url) VALUES ('${fam}', 'Brot', '${pic.url}') RETURNING id;`);
  psql(`DELETE FROM shopping_items WHERE id = '${id}';`);
  expect(await night()).toMatchObject({ waiting: 1, removed: 0 });
  // The undo re-creates the item with the old URL before the next night.
  const again = psql(`INSERT INTO shopping_items (family_id, name, image_url) VALUES ('${fam}', 'Brot', '${pic.url}') RETURNING id;`);
  expect(await night()).toMatchObject({ waiting: 0, removed: 0 });
  expect(remaining(pic)).toBe(true);
  // Let go again: it waits a full day again, from now.
  psql(`DELETE FROM shopping_items WHERE id = '${again}';`);
  expect(await night()).toMatchObject({ waiting: 1, removed: 0 });
  expect(remaining(pic)).toBe(true);
  expect(await night()).toMatchObject({ removed: 1 });
});

test("a replaced picture goes; one put back before the sweep stays", async () => {
  const fam = makeFamily();
  const first = stored("recipe-images", `${fam}/first.webp`);
  const second = stored("recipe-images", `${fam}/second.webp`);
  const third = stored("recipe-images", `${fam}/third.webp`);
  // Another recipe's picture, so that two going is not more than half of the files.
  const other = stored("recipe-images", `${fam}/other.webp`);
  psql(`INSERT INTO recipes (family_id, title, image_url) VALUES ('${fam}', 'o', '${other.url}');`);
  const id = psql(`INSERT INTO recipes (family_id, title, image_url) VALUES ('${fam}', 'r', '${first.url}') RETURNING id;`);
  psql(`UPDATE recipes SET image_url = '${second.url}' WHERE id = '${id}'; UPDATE recipes SET image_url = '${first.url}' WHERE id = '${id}';`);
  psql(`UPDATE recipes SET image_url = '${third.url}' WHERE id = '${id}';`);
  // An undo puts the first back before the night comes.
  psql(`UPDATE recipes SET image_url = '${first.url}' WHERE id = '${id}';`);
  await sweep();
  expect([remaining(first), remaining(second), remaining(third)]).toEqual([true, false, false]);
});

test("a URL is a reference in every shape text gives it", async () => {
  const fam = makeFamily();
  const files: Record<string, ReturnType<typeof stored>> = {};
  const file = (label: string, key = `${label}.webp`) => (files[label] = stored("recipe-images", `${fam}/${key}`));
  const note = (text: string) => psql(`INSERT INTO notes (family_id, content) VALUES ('${fam}', $q$${text}$q$);`);

  const trailing: Record<string, string> = {
    dot: ".", comma: ",", semicolon: ";", paren: ")", bracket: "]", brace: "}", dquote: '"', squote: "'", backtick: "`",
    colon: ":", bang: "!", pipe: "|",
  };
  for (const [label, c] of Object.entries(trailing)) note(`Foto vom Kuchen: ${file(`t-${label}`).url}${c} und mehr`);
  note(`![Kuchen](${file("md-image").url})`);
  note(`[das Rezept](${file("md-link").url} "Titel")`);
  note(`<p><img src="${file("html-dq").url}" alt="x"><img src='${file("html-sq").url}'></p>`);
  note(`${file("query").url}?v=2#oben`);
  note(`${file("fragment").url}#oben.`);
  note(`http://192.168.1.10:8100${file("absolute").url}`);
  note(`see ${file("encoded", "mit leerzeichen.webp").url}`);
  note(`two in a row: ${file("pair-a").url},${file("pair-b").url}`);
  // JSON, nested arrays and objects (settings.value is jsonb).
  psql(`INSERT INTO settings (family_id, key, value) VALUES ('${fam}', 'file-sweep-test', $q$${JSON.stringify({ a: [[file("json-a").url], { b: file("json-b").url }] })}$q$::jsonb);`);
  // A text[] column: each element its own value, not one "{a,b}" string.
  const hw = `claude-files-cleanup-${fam.slice(0, 8)}`;
  devices.push(hw);
  psql(`INSERT INTO devices (family_id, name, hardware_id, fingerprint_history) VALUES ('${fam}', 'claude test', '${hw}', ARRAY[$q$${file("array-a").url}$q$, $q$${file("array-b", "array b.webp").url}$q$]);`);
  const control = stored("recipe-images", `${fam}/nobody.webp`);

  const answer = referenceAnswer(await references())!;
  const missing = Object.entries(files).filter(([, f]) => !isReferenced("recipe-images", f.name.slice("recipe-images/".length), answer.refs));
  expect(missing.map(([label]) => label)).toEqual([]);

  expect(await sweep()).toMatchObject({ removed: 1 });
  expect(remaining(control)).toBe(false);
  expect(Object.entries(files).filter(([, f]) => !remaining(f)).map(([label]) => label)).toEqual([]);
});

test("a deleted family whose files could not be removed then is cleaned up by the next night", async () => {
  const fam = makeFamily();
  const keeper = makeFamily();
  const photo = stored("family-photos", `${fam}/p.jpg`);
  const pic = stored("recipe-images", `${fam}/r.webp`);
  const shared = stored("recipe-images", `${fam}/shared.webp`);
  psql(`INSERT INTO family_photos (family_id, mime_type, byte_size, storage_path) VALUES ('${fam}', 'image/jpeg', 1, '${fam}/p.jpg');`);
  psql(`INSERT INTO recipes (family_id, title, image_url) VALUES ('${fam}', 'r', '${pic.url}');`);
  // Another family shows one of its pictures (restored from its JSON backup).
  psql(`INSERT INTO recipes (family_id, title, image_url) VALUES ('${keeper}', 's', '${shared.url}');`);
  // The route writes the family down, deletes it, and its removal fails.
  await noteDeletedFamily(root, fam);
  expect(psql(`SELECT public.delete_family('${fam}');`)).toBe("t");
  expect([remaining(photo), remaining(pic), remaining(shared)]).toEqual([true, true, true]);
  // One night later: by the same rule as at the deletion, at once.
  const r = await night();
  expect(r.deletedFamilyFiles).toBe(2);
  expect([remaining(photo), remaining(pic), remaining(shared)]).toEqual([false, false, true]);
  expect(JSON.parse(readFileSync(path.join(root, STATE_FILE), "utf8")).deleted_families).toEqual([fam]);
  psql(`DELETE FROM recipes WHERE family_id = '${keeper}';`);
  psql(`SELECT public.purge_deleted('recipes', id) FROM recipes WHERE family_id = '${keeper}';`);
  await night();
  expect(remaining(shared)).toBe(false);
  expect(JSON.parse(readFileSync(path.join(root, STATE_FILE), "utf8")).deleted_families).toEqual([]);
});

test("deleting a family removes its files, keeps what another family's rows show, and leaves the other family alone", async () => {
  const gone = makeFamily();
  const other = makeFamily();
  const mine = stored("recipe-images", `${gone}/mine.webp`);
  const binned = stored("recipe-images", `${gone}/binned.webp`);
  const photo = stored("family-photos", `${gone}/p.jpg`);
  // The other family was restored from a JSON backup of this one: its row
  // still names this family's file.
  const restored = stored("goal-images", `${gone}/restored.webp`);
  const othersLive = stored("recipe-images", `${other}/live.webp`);
  const othersOrphan = stored("recipe-images", `${other}/orphan.webp`);

  psql(`INSERT INTO recipes (family_id, title, image_url) VALUES ('${gone}', 'm', '${mine.url}');`);
  const b = psql(`INSERT INTO recipes (family_id, title, image_url) VALUES ('${gone}', 'b', '${binned.url}') RETURNING id;`);
  psql(`DELETE FROM recipes WHERE id = '${b}';`);
  psql(`INSERT INTO family_photos (family_id, mime_type, byte_size, storage_path) VALUES ('${gone}', 'image/jpeg', 1, '${gone}/p.jpg');`);
  psql(`INSERT INTO recipes (family_id, title, image_url) VALUES ('${other}', 'l', '${othersLive.url}');`);
  psql(`INSERT INTO recipes (family_id, title, image_url) VALUES ('${other}', 'from backup', '${restored.url}');`);

  // Before the family is deleted, its files are all its rows' (binned too).
  expect(await removeFamilyFiles({ root, familyId: gone, fetchReferences: references })).toEqual({ removed: 0, referenced: 4 });

  expect(psql(`SELECT public.delete_family('${gone}');`)).toBe("t");
  expect(await removeFamilyFiles({ root, familyId: gone, fetchReferences: references })).toEqual({ removed: 3, referenced: 1 });
  expect({
    mine: existsSync(mine.file), binned: existsSync(binned.file), photo: existsSync(photo.file),
    restored: existsSync(restored.file), othersLive: existsSync(othersLive.file), othersOrphan: existsSync(othersOrphan.file),
  }).toEqual({ mine: false, binned: false, photo: false, restored: true, othersLive: true, othersOrphan: true });
});

/**
 * One row per bucket that the function must see. A bucket added to
 * lib/files/store.ts without an entry here fails, so whoever adds it checks
 * that the rows naming its files are ones the function reads.
 */
const BUCKET_FIXTURES: Record<string, (fam: string, url: string, key: string) => void> = {
  "recipe-images": (fam, url) => psql(`INSERT INTO recipes (family_id, title, image_url) VALUES ('${fam}', 'r', '${url}');`),
  "vehicle-images": (fam, url) => psql(`INSERT INTO vehicles (family_id, vendor, nickname, image_url) VALUES ('${fam}', 'generic-ev', 'Auto', '${url}');`),
  "goal-images": (fam, url) => {
    const person = psql(`INSERT INTO people (family_id, name) VALUES ('${fam}', 'Kind') RETURNING id;`);
    const account = psql(`INSERT INTO pocket_money_accounts (family_id, person_id) VALUES ('${fam}', '${person}') RETURNING id;`);
    psql(`INSERT INTO pocket_money_goals (account_id, name, target_amount_cents, image_url) VALUES ('${account}', 'Rad', 100, '${url}');`);
  },
  "device-images": (fam, url) => psql(`INSERT INTO catalogue_items (family_id, kind, entity_id, name, image_url) VALUES ('${fam}', 'ha_entity', 'light.x', 'Licht', '${url}');`),
  "shopping-images": (fam, url) => psql(`INSERT INTO shopping_items (family_id, name, image_url) VALUES ('${fam}', 'Milch', '${url}');`),
  "birthday-images": (fam, url) => psql(`INSERT INTO birthdays (family_id, name, date, image_url) VALUES ('${fam}', 'Oma', '1950-05-01', '${url}');`),
  "family-photos": (fam, _url, key) => psql(`INSERT INTO family_photos (family_id, mime_type, byte_size, storage_path) VALUES ('${fam}', 'image/jpeg', 1, '${key}');`),
};

test("every bucket's files are seen through the rows that name them", async () => {
  const fam = makeFamily();
  const buckets = [...PUBLIC_BUCKETS, ...PRIVATE_BUCKETS] as string[];
  expect(buckets.filter((b) => !BUCKET_FIXTURES[b]), "buckets without a row fixture here").toEqual([]);
  const answer0 = referenceAnswer(await references())!;
  for (const bucket of buckets) {
    const key = `${fam}/fixture.webp`;
    expect(isReferenced(bucket, key, answer0.refs), `${bucket} before`).toBe(false);
    BUCKET_FIXTURES[bucket](fam, `/storage/v1/object/public/${bucket}/${key}`, key);
  }
  const answer = referenceAnswer(await references())!;
  expect(answer.families).toBeGreaterThan(0);
  expect(buckets.filter((b) => !isReferenced(b, `${fam}/fixture.webp`, answer.refs))).toEqual([]);
});

test("every schema with the app's tables is one the function reads", () => {
  // Schemas of the platform or of extensions, never the app's own data.
  const NOT_THE_APPS = ["auth", "storage", "realtime", "_realtime", "vault", "cron", "extensions", "graphql", "graphql_public",
    "net", "pgsodium", "pgsodium_masks", "supabase_functions", "supabase_migrations", "pgbouncer", "_analytics", "_supavisor"];
  const withTables = psql(`SELECT DISTINCT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%' ORDER BY 1;`)
    .split("\n").filter(Boolean).filter((s) => !NOT_THE_APPS.includes(s));
  const def = psql(`SELECT pg_get_functiondef('public.stored_file_references()'::regprocedure);`);
  const read = def.match(/nspname IN \(([^)]*)\)/)?.[1] ?? "";
  expect(withTables.filter((s) => !read.includes(`'${s}'`)), "schemas with tables the function does not search").toEqual([]);
});

test("the function is the service role's only, and answers with the family count", async () => {
  const fresh = makeFamily();
  const acl = psql(`SELECT array_to_string(proacl, ',') FROM pg_proc WHERE proname = 'stored_file_references';`);
  expect(acl).toContain("service_role=X");
  expect(acl).not.toMatch(/(^|,)=X/);
  expect(acl).not.toMatch(/(anon|authenticated)=X/);
  const config = psql(`SELECT array_to_string(proconfig, ',') FROM pg_proc WHERE proname = 'stored_file_references';`);
  expect(config).toContain("row_security=off");
  expect(config).toMatch(/statement_timeout=120s/);
  const answer = referenceAnswer(await references());
  // Other specs add and remove families meanwhile: it counts them, at least ours.
  expect(answer?.families).toBeGreaterThanOrEqual(families.length);
  // ...and lists them (123), as many ids as it counts.
  expect(answer?.familyIds?.size).toBe(answer?.families);
  expect(answer?.familyIds?.has(fresh)).toBe(true);
});

test("a picture named again between two nights, then let go again, waits a full day from then", async () => {
  // Release, re-reference, release, all between two nightly runs: only the
  // frequent pass sees the middle of it.
  const fam = makeFamily();
  const flip = stored("shopping-images", `${fam}/flip.webp`);
  const live = [0, 1, 2].map((i) => stored("recipe-images", `${fam}/live${i}.webp`));
  for (const l of live) psql(`INSERT INTO recipes (family_id, title, image_url) VALUES ('${fam}', 'l', '${l.url}');`);
  const id = psql(`INSERT INTO shopping_items (family_id, name, image_url) VALUES ('${fam}', 'Milch', '${flip.url}') RETURNING id;`);
  psql(`DELETE FROM shopping_items WHERE id = '${id}';`);
  expect(await night()).toMatchObject({ waiting: 1, removed: 0 });
  // The next afternoon: an undo brings the item back for a while...
  const again = psql(`INSERT INTO shopping_items (family_id, name, image_url) VALUES ('${fam}', 'Milch', '${flip.url}') RETURNING id;`);
  const pass = (at: number) => sweepStoredFiles({ root, fetchReferences: references, now: at, remove: false });
  expect(await pass(clock + 12 * HOUR)).toMatchObject({ waiting: 0, removed: 0 });
  // ...and it is deleted again, minutes before the night.
  psql(`DELETE FROM shopping_items WHERE id = '${again}';`);
  expect(await pass(clock + 12 * HOUR + 15 * MINUTE)).toMatchObject({ waiting: 1, removed: 0 });
  expect(await night()).toMatchObject({ waiting: 1, removed: 0 });
  expect(remaining(flip), "let go 12 h ago, not a day").toBe(true);
  expect(await night()).toMatchObject({ removed: 1 });
  expect(live.every(remaining)).toBe(true);
});

test("only folders of families the database holds: a folder for one it does not is never touched", async () => {
  const fam = makeFamily();
  const absent = randomUUID();
  const live = [0, 1, 2].map((i) => stored("recipe-images", `${fam}/live${i}.webp`));
  for (const l of live) psql(`INSERT INTO recipes (family_id, title, image_url) VALUES ('${fam}', 'l', '${l.url}');`);
  // A picture from long before the sweep: the family exists, nothing names it.
  const leftOver = stored("recipe-images", `${fam}/left-over.webp`);
  const long = new Date("2019-06-01T00:00:00Z");
  utimesSync(leftOver.file, long, long);
  // Another server's family copied in (the old id a JSON restore's rows keep,
  // or a moved folder), with old dates and new.
  const theirs = [stored("family-photos", `${absent}/p.jpg`), stored("recipe-images", `${absent}/r.webp`)];
  utimesSync(theirs[0].file, long, long);
  const r = await sweep();
  expect(r).toMatchObject({ removed: 1, noFamily: 2 });
  expect([remaining(leftOver), ...theirs.map(remaining)]).toEqual([false, true, true]);
});

test("a restore in progress cannot lose its files", async () => {
  // The .zip restore creates the family, links each file in under the new
  // family's key (keeping the archive's old mtime, moving ctime), and only
  // then inserts the rows. A night may fall anywhere in between.
  const fam = makeFamily();
  const staging = mkdtempSync(path.join(tmpdir(), "file-sweep-staging-"));
  try {
    const keys = ["a.webp", "b.webp", "c.webp"].map((n) => `${fam}/${n}`);
    const placed = keys.map((key) => {
      const src = path.join(staging, key.replace("/", "-"));
      writeFileSync(src, "x");
      utimesSync(src, new Date("2019-06-01T00:00:00Z"), new Date("2019-06-01T00:00:00Z"));
      const file = path.join(root, "recipe-images", ...key.split("/"));
      mkdirSync(path.dirname(file), { recursive: true });
      linkSync(src, file); // what placeObject does
      return { file, url: `/storage/v1/object/public/recipe-images/${key}` };
    });
    // The real clock: the files were linked just now.
    const now = Date.now();
    const run = (at: number) => sweepStoredFiles({ root, fetchReferences: references, now: at });
    // A night while no row names them yet: written down, nothing more.
    expect(await run(now)).toMatchObject({ removed: 0, waiting: 3 });
    // The restore stalls for a whole day without its rows: still the inode's
    // day (ctime), whatever the archive's dates, and more than half are due.
    const stalled = await run(now + CANDIDATE_WAIT_MS);
    expect(stalled.removed).toBe(0);
    expect(placed.every((p) => existsSync(p.file))).toBe(true);
    // The rows arrive: every file is named, and the list is empty again.
    for (const p of placed) psql(`INSERT INTO recipes (family_id, title, image_url) VALUES ('${fam}', 'r', '${p.url}');`);
    expect(await run(now + 2 * CANDIDATE_WAIT_MS)).toMatchObject({ removed: 0, waiting: 0 });
    expect(JSON.parse(readFileSync(path.join(root, STATE_FILE), "utf8")).candidates).toEqual({});
    expect(placed.every((p) => existsSync(p.file))).toBe(true);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
});
