import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DB_CONTAINER, SKIP_WITHOUT_DATABASE, dbContainer } from "./whole-database";

/**
 * Migration 108 against the running database: notes gain a kind and,
 * for drawn notes, their strokes — and a family's pre-unification
 * handwritten note (strokes in its `family_note` settings row) becomes
 * a drawn record with its pin carried over.
 *
 * Each test runs inside BEGIN ... ROLLBACK and leaves nothing behind.
 * The first one takes the notes table back to how it was before 108
 * inside that transaction (both columns gone), writes rows the old
 * way, then applies the file TWICE and checks the typed rows are
 * exactly as they were and the drawn note exists exactly once.
 */

test.skip(SKIP_WITHOUT_DATABASE, "no database container reachable, and no FAMILY_CODE promising a stack");

const MIGRATION = readFileSync(join(__dirname, "..", "docker", "migrations", "108_notes_drawn.sql"), "utf8");

function psql(sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-v", "ON_ERROR_STOP=1"],
    { input: `BEGIN;\n${sql}\nROLLBACK;\n`, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
  ).trim();
}

const FAMILY = "0f0f0f0f-0000-4000-8000-0000000108a1";
const family = `INSERT INTO families (id, name, join_code) VALUES ('${FAMILY}', 'claude-notes-drawn', 'CLND' || upper(substr(md5(random()::text), 1, 6)));`;
const STROKES = `[{"color": "#1F2937", "size": 14, "points": [{"x": 10, "y": 20}, {"x": 30, "y": 40}]}, {"color": "#DC2626", "size": 6, "points": [{"x": 100, "y": 100}]}]`;
const typedSnapshot = (label: string) =>
  `SELECT '${label}:' || string_agg(id::text || '|' || content || '|' || pinned::text, ';' ORDER BY content) FROM notes WHERE family_id = '${FAMILY}' AND content <> '';`;

test("applied twice on a table from before 108: typed notes untouched, the settings note becomes one drawn record", () => {
  expect(DB_CONTAINER).not.toBeNull();
  const out = psql(`
    ALTER TABLE public.notes DROP COLUMN IF EXISTS kind;
    ALTER TABLE public.notes DROP COLUMN IF EXISTS strokes;
    ${family}
    -- Typed notes the old way: one pinned, one not, one binned.
    INSERT INTO notes (family_id, content, pinned) VALUES
      ('${FAMILY}', 'Water the plants', true),
      ('${FAMILY}', 'Call the plumber', false);
    INSERT INTO notes (family_id, content, deleted_at) VALUES ('${FAMILY}', 'Binned thought', now());
    -- The pre-unification handwritten note: strokes and a pin in settings.
    INSERT INTO settings (family_id, key, value) VALUES
      ('${FAMILY}', 'family_note', '{"strokes": ${STROKES}, "pinned": true, "style": "sticky", "paper": "pink"}'::jsonb);
    ${typedSnapshot("before")}
    ${MIGRATION}
    ${MIGRATION}
    ${typedSnapshot("after")}
    SELECT 'drawn:' || count(*) FROM notes WHERE family_id = '${FAMILY}' AND kind = 'drawn';
    SELECT 'drawnrow:' || content || '|' || pinned::text || '|' || (strokes = '${STROKES}'::jsonb)::text
      FROM notes WHERE family_id = '${FAMILY}' AND kind = 'drawn';
    SELECT 'kinds:' || string_agg(DISTINCT kind, ',') FROM notes WHERE family_id = '${FAMILY}';
    SELECT 'typedstrokes:' || count(*) FROM notes WHERE family_id = '${FAMILY}' AND kind = 'typed' AND strokes IS NOT NULL;
    SELECT 'columns:' || column_name || ',' || data_type || ',' || is_nullable || ',' || coalesce(column_default, '')
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'notes' AND column_name IN ('kind', 'strokes')
     ORDER BY column_name;
    SELECT 'settings:' || value::text FROM settings WHERE family_id = '${FAMILY}' AND key = 'family_note';`);
  const before = /^before:(.*)$/m.exec(out)?.[1];
  const after = /^after:(.*)$/m.exec(out)?.[1];
  expect(before).toBeTruthy();
  expect(after).toBe(before);
  // Exactly one drawn record, created once although the file ran twice,
  // with empty text, the pin carried over and the strokes byte-equal.
  expect(out).toContain("drawn:1");
  expect(out).toContain("drawnrow:|true|true");
  expect(out).toContain("kinds:drawn,typed");
  expect(out).toContain("typedstrokes:0");
  expect(out).toContain("columns:kind,text,NO,'typed'::text");
  expect(out).toContain("columns:strokes,jsonb,YES,");
  // The settings row is left exactly as it was — the dress lives there.
  expect(out).toContain('"pinned": true');
  expect(out).toContain('"paper": "pink"');
});

test("a family with no ink in its settings note gains no drawn record", () => {
  const out = psql(`
    ${family}
    INSERT INTO notes (family_id, content, pinned) VALUES ('${FAMILY}', 'Only typed', true);
    INSERT INTO settings (family_id, key, value) VALUES
      ('${FAMILY}', 'family_note', '{"strokes": [], "pinned": false, "style": "plain", "paper": "mint"}'::jsonb);
    ${MIGRATION}
    SELECT 'drawn:' || count(*) FROM notes WHERE family_id = '${FAMILY}' AND kind = 'drawn';
    SELECT 'all:' || count(*) FROM notes WHERE family_id = '${FAMILY}';`);
  expect(out).toContain("drawn:0");
  expect(out).toContain("all:1");
});

test("a drawn note written the new way round-trips its strokes", () => {
  const out = psql(`
    ${MIGRATION}
    ${family}
    INSERT INTO notes (family_id, content, kind, strokes, pinned) VALUES
      ('${FAMILY}', '', 'drawn', '${STROKES}'::jsonb, true);
    SELECT 'row:' || kind || '|' || pinned::text || '|' || (strokes = '${STROKES}'::jsonb)::text
      FROM notes WHERE family_id = '${FAMILY}';`);
  expect(out).toContain("row:drawn|true|true");
});
