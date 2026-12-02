import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DB_CONTAINER, SKIP_WITHOUT_DATABASE, dbContainer } from "./whole-database";

/**
 * Migration 102 (#625) against the running database: birthdays.year_known,
 * kept in step with the date by a trigger, so a birthday without a birth
 * year (stored in 2400) can never be read as one with a year.
 *
 * Each test runs inside BEGIN ... ROLLBACK and leaves nothing behind. The
 * first one takes the table back to how it was before 102 inside that
 * transaction (column and trigger gone), writes rows the old way, then
 * applies the file TWICE and checks that the rows are exactly as they were.
 */

test.skip(SKIP_WITHOUT_DATABASE, "no database container reachable, and no FAMILY_CODE promising a stack");

const MIGRATION = readFileSync(join(__dirname, "..", "docker", "migrations", "102_birthday_year_known.sql"), "utf8");

function psql(sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-v", "ON_ERROR_STOP=1"],
    { input: `BEGIN;\n${sql}\nROLLBACK;\n`, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
  ).trim();
}

const FAMILY = "0f0f0f0f-0000-4000-8000-0000000b1d01";
const family = `INSERT INTO families (id, name, join_code) VALUES ('${FAMILY}', 'claude-birthday-year', 'CLBY' || upper(substr(md5(random()::text), 1, 6)));`;
const snapshot = (label: string) =>
  `SELECT '${label}:' || string_agg(id::text || '|' || name || '|' || date::text || '|' || coalesce(image_url, '') || '|' || coalesce(notify_days_before::text, '') || '|' || coalesce(deleted_at::text, ''), ';' ORDER BY name) FROM birthdays WHERE family_id = '${FAMILY}';`;

test("applied twice on a table from before 102: existing rows untouched, every one year_known = true", () => {
  expect(DB_CONTAINER).not.toBeNull();
  const out = psql(`
    DROP TRIGGER IF EXISTS birthdays_year_known ON public.birthdays;
    ALTER TABLE public.birthdays DROP COLUMN IF EXISTS year_known;
    ${family}
    -- What the form wrote before 102: a full date, a blank year as this year, a binned one.
    INSERT INTO birthdays (family_id, name, date, notify_days_before, image_url) VALUES
      ('${FAMILY}', 'Oma', '1941-05-09', 14, '/storage/v1/object/public/recipe-images/x.webp'),
      ('${FAMILY}', 'Nils', make_date(extract(year from now())::int, 11, 5), 7, NULL);
    INSERT INTO birthdays (family_id, name, date, deleted_at) VALUES ('${FAMILY}', 'Binned', '1990-01-01', now());
    ${snapshot("before")}
    ${MIGRATION}
    ${MIGRATION}
    ${snapshot("after")}
    SELECT 'flags:' || string_agg(name || '=' || year_known::text, ',' ORDER BY name) FROM birthdays WHERE family_id = '${FAMILY}';
    SELECT 'column:' || data_type || ',' || is_nullable || ',' || column_default FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'birthdays' AND column_name = 'year_known';
    SELECT 'triggers:' || count(*) FROM pg_trigger WHERE tgrelid = 'public.birthdays'::regclass AND tgname = 'birthdays_year_known';`);
  const before = /^before:(.*)$/m.exec(out)?.[1];
  const after = /^after:(.*)$/m.exec(out)?.[1];
  expect(before).toBeTruthy();
  expect(after).toBe(before);
  expect(out).toContain("flags:Binned=true,Nils=true,Oma=true");
  expect(out).toContain("column:boolean,NO,true");
  expect(out).toContain("triggers:1");
});

test("the trigger keeps year_known equal to 'the year is not 2400', whatever a writer sends", () => {
  const out = psql(`
    ${MIGRATION}
    ${family}
    -- The import and the form: no year is 2400, a year is a year.
    INSERT INTO birthdays (family_id, name, date) VALUES ('${FAMILY}', 'Yearless', '2400-02-29'), ('${FAMILY}', 'Known', '1990-03-05');
    -- A restored backup and an older image send whatever they have.
    INSERT INTO birthdays (family_id, name, date, year_known) VALUES
      ('${FAMILY}', 'LiesFalse', '1985-01-01', false),
      ('${FAMILY}', 'LiesTrue', '2400-06-01', true);
    SELECT 'insert:' || string_agg(name || '=' || year_known::text, ',' ORDER BY name) FROM birthdays WHERE family_id = '${FAMILY}';
    UPDATE birthdays SET date = '1990-02-28' WHERE family_id = '${FAMILY}' AND name = 'Yearless';
    UPDATE birthdays SET date = '2400-03-05' WHERE family_id = '${FAMILY}' AND name = 'Known';
    UPDATE birthdays SET year_known = false WHERE family_id = '${FAMILY}' AND name = 'LiesFalse';
    UPDATE birthdays SET name = 'Renamed' WHERE family_id = '${FAMILY}' AND name = 'LiesTrue';
    SELECT 'update:' || string_agg(name || '=' || year_known::text, ',' ORDER BY name) FROM birthdays WHERE family_id = '${FAMILY}';
    -- The soft delete goes through an UPDATE too.
    DELETE FROM birthdays WHERE family_id = '${FAMILY}' AND name = 'Known';
    SELECT 'binned:' || year_known::text || ',' || (deleted_at IS NOT NULL)::text FROM birthdays WHERE family_id = '${FAMILY}' AND name = 'Known';`);
  expect(out).toContain("insert:Known=true,LiesFalse=true,LiesTrue=false,Yearless=false");
  expect(out).toContain("update:Known=false,LiesFalse=true,Renamed=false,Yearless=true");
  expect(out).toContain("binned:false,true");
});

test("the browser roles still read and write birthdays as before; the trigger function is not callable by them", () => {
  const out = psql(`
    ${MIGRATION}
    SELECT 'auth-select:' || has_column_privilege('authenticated', 'public.birthdays', 'year_known', 'SELECT')::text;
    SELECT 'anon-exec:' || has_function_privilege('anon', 'public.birthdays_set_year_known()', 'EXECUTE')::text;
    SELECT 'auth-exec:' || has_function_privilege('authenticated', 'public.birthdays_set_year_known()', 'EXECUTE')::text;
    SELECT 'service-exec:' || has_function_privilege('service_role', 'public.birthdays_set_year_known()', 'EXECUTE')::text;`);
  expect(out).toContain("auth-select:true");
  expect(out).toContain("anon-exec:false");
  expect(out).toContain("auth-exec:false");
  expect(out).toContain("service-exec:false");
});
