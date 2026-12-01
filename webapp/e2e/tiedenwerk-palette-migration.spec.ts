import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  acquireWholeDatabase,
  releaseWholeDatabase,
  dbContainer,
  SKIP_WITHOUT_DATABASE,
} from "./whole-database";

/**
 * migrations/096_tiedenwerk_palette.sql: the old Design page saved
 * `palette: "sand"` whenever anything on it changed, so most families that
 * ever touched it would keep Sand after the rename without having chosen
 * it. The migration moves every Sand family to the Tiedenwerk palette once;
 * the other tones and every other theme field stay. Found in the upgrade
 * rehearsal: a family that had only switched to the 24-hour clock kept the
 * old look, while a family that had never opened the page got the new one.
 */

const FILE = "migrations/096_tiedenwerk_palette.sql";
const MIGRATION = readFileSync(join(process.cwd(), "docker", FILE), "utf8");

test("the file touches only the palette of a Sand theme", () => {
  expect(MIGRATION).toMatch(/jsonb_set\(value, '\{palette\}', '"tiedenwerk"'\)/);
  expect(MIGRATION).toMatch(/WHERE key = 'theme'/);
  expect(MIGRATION).toMatch(/value->>'palette' = 'sand'/);
  expect(MIGRATION).not.toMatch(/\b(DELETE|DROP|TRUNCATE)\b/i);
});

test.describe("against the database", () => {
  test.skip(SKIP_WITHOUT_DATABASE, "no database container reachable, and no FAMILY_CODE promising a stack");
  test.beforeEach(acquireWholeDatabase);
  test.afterEach(releaseWholeDatabase);

  function psql(script: string): string {
    return execFileSync(
      "docker",
      ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-v", "ON_ERROR_STOP=1"],
      { input: script, encoding: "utf8" },
    ).trim();
  }

  test("Sand moves to Tiedenwerk with the other fields intact; other tones and no palette stay", () => {
    const fams = { sand: randomUUID(), sage: randomUUID(), none: randomUUID() };
    const seed = Object.entries(fams)
      .map(
        ([tag, id]) => `INSERT INTO public.families (id, name, join_code) VALUES ('${id}', 'palette-${tag}', 'PL' || upper(substr(md5(random()::text), 1, 8)));`,
      )
      .join("\n");
    const out = psql(`BEGIN;
${seed}
INSERT INTO public.settings (family_id, key, value) VALUES
  ('${fams.sand}', 'theme', '{"palette":"sand","use24Hour":true,"showSeconds":false}'),
  ('${fams.sage}', 'theme', '{"palette":"salbei","use24Hour":false}'),
  ('${fams.none}', 'theme', '{"use24Hour":true}');
${MIGRATION}
SELECT f.name || '|' || coalesce(s.value->>'palette', '-') || '|' || coalesce(s.value->>'use24Hour', '-') || '|' || coalesce(s.value->>'showSeconds', '-')
  FROM public.settings s JOIN public.families f ON f.id = s.family_id
 WHERE s.family_id IN ('${fams.sand}', '${fams.sage}', '${fams.none}') AND s.key = 'theme'
 ORDER BY f.name;
ROLLBACK;
`).split("\n");
    expect(out).toEqual(["palette-none|-|true|-", "palette-sage|salbei|false|-", "palette-sand|tiedenwerk|true|false"]);
    expect(psql(`SELECT count(*) FROM public.families WHERE id = '${fams.sand}';`)).toBe("0");
  });
});
