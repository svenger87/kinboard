import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DB_CONTAINER, SKIP_WITHOUT_DATABASE, dbContainer } from "./whole-database";

/**
 * Migration 103 (#625) against the running database: birthdays.contact_source
 * and contact_sync for the Google Contacts sync, one synced row per contact
 * and family. Each test runs inside BEGIN ... ROLLBACK; the first takes the
 * table back to before 103, writes rows the old way and applies the file
 * TWICE.
 */

test.skip(SKIP_WITHOUT_DATABASE, "no database container reachable, and no FAMILY_CODE promising a stack");

const MIGRATION = readFileSync(join(__dirname, "..", "docker", "migrations", "103_birthday_contact_source.sql"), "utf8");

function psql(sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-v", "ON_ERROR_STOP=1"],
    { input: `BEGIN;\n${sql}\nROLLBACK;\n`, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
  ).trim();
}

const A = "0f0f0f0f-0000-4000-8000-0000000b1d03";
const B = "0f0f0f0f-0000-4000-8000-0000000b1d04";
const families = [A, B]
  .map((id, i) => `INSERT INTO families (id, name, join_code) VALUES ('${id}', 'claude-contact-source-${i}', 'CLCS' || upper(substr(md5(random()::text), 1, 6)));`)
  .join("\n");
const snapshot = (label: string) =>
  `SELECT '${label}:' || string_agg(id::text || '|' || name || '|' || date::text || '|' || year_known::text || '|' || coalesce(image_url, '') || '|' || coalesce(deleted_at::text, ''), ';' ORDER BY name) FROM birthdays WHERE family_id = '${A}';`;

test("applied twice on a table from before 103: existing rows untouched, none of them synced", () => {
  expect(DB_CONTAINER).not.toBeNull();
  const out = psql(`
    DROP TRIGGER IF EXISTS birthdays_contact_tombstone ON public.birthdays;
    DROP TABLE IF EXISTS public.birthday_contact_tombstones;
    DROP INDEX IF EXISTS public.birthdays_contact_source;
    ALTER TABLE public.birthdays DROP COLUMN IF EXISTS contact_source, DROP COLUMN IF EXISTS contact_sync;
    ${families}
    INSERT INTO birthdays (family_id, name, date, image_url) VALUES
      ('${A}', 'Oma', '1941-05-09', '/storage/v1/object/public/birthday-images/x.webp'),
      ('${A}', 'Nils', '2400-11-05', NULL);
    INSERT INTO birthdays (family_id, name, date, deleted_at) VALUES ('${A}', 'Binned', '1990-01-01', now());
    ${snapshot("before")}
    ${MIGRATION}
    ${MIGRATION}
    ${snapshot("after")}
    SELECT 'synced:' || count(*) FILTER (WHERE contact_source IS NOT NULL OR contact_sync IS NOT NULL) FROM birthdays;
    SELECT 'column:' || column_name || ',' || data_type || ',' || is_nullable || ',' || coalesce(column_default, '-') FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'birthdays' AND column_name IN ('contact_source', 'contact_sync') ORDER BY column_name;
    SELECT 'index:' || indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'birthdays_contact_source';
    SELECT 'tombstones:' || count(*) FROM birthday_contact_tombstones WHERE family_id = '${A}';
    SELECT 'triggers:' || count(*) FROM pg_trigger WHERE tgrelid = 'public.birthdays'::regclass AND tgname = 'birthdays_contact_tombstone';`);
  const before = /^before:(.*)$/m.exec(out)?.[1];
  expect(before).toBeTruthy();
  expect(/^after:(.*)$/m.exec(out)?.[1]).toBe(before);
  expect(out).toContain("synced:0");
  expect(out).toContain("column:contact_source,text,YES,-");
  expect(out).toContain("column:contact_sync,jsonb,YES,-");
  expect(out).toContain("tombstones:0");
  expect(out).toContain("triggers:1");
  expect(out).toMatch(/index:CREATE UNIQUE INDEX birthdays_contact_source ON public\.birthdays USING btree \(family_id, contact_source\) WHERE \(contact_source IS NOT NULL\)/);
});

test("one synced row per contact and family; unsynced rows and other families are free", () => {
  const out = psql(`
    ${MIGRATION}
    ${families}
    INSERT INTO birthdays (family_id, name, date) VALUES ('${A}', 'Typed', '1990-01-01'), ('${A}', 'Typed too', '1990-01-01');
    INSERT INTO birthdays (family_id, name, date, contact_source, contact_sync) VALUES
      ('${A}', 'Mia', '2015-03-05', 'people/c1', '{"row":"r","src":"s","photo":""}'),
      ('${B}', 'Mia', '2015-03-05', 'people/c1', '{"row":"r","src":"s","photo":""}');
    SELECT 'rows:' || count(*) FROM birthdays WHERE family_id IN ('${A}', '${B}');
    SAVEPOINT twice;
    DO $$
    BEGIN
      INSERT INTO birthdays (family_id, name, date, contact_source) VALUES ('${A}', 'Mia again', '2015-03-05', 'people/c1');
      RAISE NOTICE 'no-conflict';
    EXCEPTION WHEN unique_violation THEN
      RAISE NOTICE 'conflict';
    END $$;
    SELECT 'dupes:' || count(*) FROM birthdays WHERE family_id = '${A}' AND contact_source = 'people/c1';
    -- The year_known trigger (102) still sees the synced rows like any other.
    SELECT 'flags:' || string_agg(name || '=' || year_known::text, ',' ORDER BY name) FROM birthdays WHERE family_id = '${A}';`);
  expect(out).toContain("rows:4");
  expect(out).toContain("dupes:1");
  expect(out).toContain("flags:Mia=true,Typed=true,Typed too=true");
});

test("a synced birthday deleted for real leaves a tombstone; the bin, other rows and a deleted family don't", () => {
  const out = psql(`
    ${MIGRATION}
    ${families}
    INSERT INTO birthdays (family_id, name, date, contact_source) VALUES
      ('${A}', 'Mia', '2015-03-05', 'people/c1'),
      ('${A}', 'Ben', '2400-08-03', 'people/c2');
    INSERT INTO birthdays (family_id, name, date) VALUES ('${A}', 'Typed', '1990-01-01');
    INSERT INTO birthdays (family_id, name, date, contact_source) VALUES ('${B}', 'Ida', '2019-02-28', 'people/c3');
    -- Into the recycle bin: a soft delete, no tombstone yet.
    DELETE FROM birthdays WHERE family_id = '${A}' AND name IN ('Mia', 'Typed');
    SELECT 'binned:' || count(*) FILTER (WHERE deleted_at IS NOT NULL) || ',' || (SELECT count(*) FROM birthday_contact_tombstones WHERE family_id = '${A}') FROM birthdays WHERE family_id = '${A}';
    -- The purge: deleted for real.
    SELECT set_config('kinboard.hard_delete', 'on', true);
    DELETE FROM birthdays WHERE family_id = '${A}' AND deleted_at IS NOT NULL;
    DELETE FROM birthdays WHERE family_id = '${A}' AND name = 'Mia';
    SELECT 'purged:' || string_agg(contact_source, ',' ORDER BY contact_source) FROM birthday_contact_tombstones WHERE family_id = '${A}';
    -- Twice is still one.
    INSERT INTO birthdays (family_id, name, date, contact_source) VALUES ('${A}', 'Mia', '2015-03-05', 'people/c1');
    DELETE FROM birthdays WHERE family_id = '${A}' AND contact_source = 'people/c1';
    SELECT 'again:' || count(*) FROM birthday_contact_tombstones WHERE family_id = '${A}';
    -- A family deleted takes everything along and leaves no tombstone behind.
    DELETE FROM families WHERE id = '${B}';
    SELECT 'family:' || count(*) FROM birthday_contact_tombstones WHERE family_id = '${B}';
    SELECT 'anon:' || has_table_privilege('anon', 'public.birthday_contact_tombstones', 'SELECT')::text
      || ',' || has_table_privilege('authenticated', 'public.birthday_contact_tombstones', 'SELECT')::text
      || ',' || has_table_privilege('authenticated', 'public.birthday_contact_tombstones', 'INSERT')::text
      || ',' || has_function_privilege('authenticated', 'public.birthdays_contact_tombstone()', 'EXECUTE')::text
      || ',' || has_function_privilege('anon', 'public.birthdays_contact_tombstone()', 'EXECUTE')::text;
    SELECT 'rls:' || relrowsecurity::text FROM pg_class WHERE oid = 'public.birthday_contact_tombstones'::regclass;`);
  expect(out).toContain("binned:2,0");
  expect(out).toContain("purged:people/c1");
  expect(out).toContain("again:1");
  expect(out).toContain("family:0");
  expect(out).toContain("anon:false,false,false,false,false");
  expect(out).toContain("rls:true");
});
