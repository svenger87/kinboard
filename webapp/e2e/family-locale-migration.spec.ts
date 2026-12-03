import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COUNTRY_LANGUAGE } from "../src/lib/family-language";
import {
  acquireWholeDatabase,
  releaseWholeDatabase,
  dbContainer,
  SKIP_WITHOUT_DATABASE,
} from "./whole-database";

/**
 * migrations/108_family_locale.sql against a real database (RFC-015 §11):
 * a family without a saved language gets the one it has been getting, a
 * family with one keeps it, and a second run changes nothing.
 *
 * The expected language for each region comes from COUNTRY_LANGUAGE, the
 * table the server resolves with, so the SQL CASE and the TypeScript cannot
 * drift: a country added on one side only is red.
 *
 * Like holiday-region-migration.spec.ts, everything runs in one psql session
 * inside BEGIN ... ROLLBACK under the whole-database lock, so the database
 * is left exactly as it was found.
 */

test.skip(SKIP_WITHOUT_DATABASE, "no database container reachable, and no FAMILY_CODE promising a stack");

test.beforeEach(acquireWholeDatabase);
test.afterEach(releaseWholeDatabase);

const MIGRATION = readFileSync(join(process.cwd(), "docker/migrations/108_family_locale.sql"), "utf8");

function psql(script: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-v", "ON_ERROR_STOP=1"],
    { input: script, encoding: "utf8" },
  ).trim();
}

const lit = (value: unknown) => `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;

const SNAPSHOT = (tag: string) =>
  `SELECT '${tag}|' || coalesce(string_agg(family_id || '=' || value::text || '@' || ctid::text, ',' ORDER BY family_id), '')
     FROM public.settings WHERE key = 'locale';`;

function parseSnapshot(line: string | undefined): Map<string, string> {
  const body = (line ?? "").split("|").slice(1).join("|");
  return new Map(body ? body.split(",").map((e) => [e.slice(0, 36), e.slice(37)] as [string, string]) : []);
}

test("every family keeps the language it was getting, a saved one is untouched, a second run changes nothing", () => {
  const region = (code: string | null) => ({ holiday_region: { code, chosen: true } });
  const cases: [Record<string, unknown>, string][] = [
    // Every country the server gives a language to, by country and by subdivision.
    ...Object.entries(COUNTRY_LANGUAGE).flatMap(([country, language]): [Record<string, unknown>, string][] => [
      [region(country), language],
      [region(`${country}-1`), language],
    ]),
    // No region (a new family's "none yet", or no row at all): German, as its pushes were.
    [region(null), "de"],
    [{}, "de"],
    // A region whose country Tiedenwerk ships no language for: English, as its holiday names were.
    [region("GB-ENG"), "en"],
    [region("US"), "en"],
    [region("NL"), "en"],
    // A saved language always wins and is never rewritten, even an odd one.
    [{ locale: "zh", ...region("DE-BY") }, "zh"],
    [{ locale: "fr" }, "fr"],
    [{ locale: "xx", ...region("FR") }, "xx"],
  ];
  const ids = cases.map(() => randomUUID());
  const list = ids.map((id) => `'${id}'`).join(",");

  const outside = () => psql(SNAPSHOT("O"));
  const before = parseSnapshot(outside());

  const setup = cases
    .map(([settings], i) =>
      [
        `INSERT INTO public.families (id, name, join_code) VALUES ('${ids[i]}', 'family-locale-test', 'FL' || upper(substr(md5(random()::text), 1, 8)));`,
        ...Object.entries(settings).map(
          ([key, value]) => `INSERT INTO public.settings (family_id, key, value) VALUES ('${ids[i]}', '${key}', ${lit(value)});`,
        ),
      ].join("\n"),
    )
    .join("\n");

  const out = psql(`BEGIN;
${setup}
${MIGRATION}
SELECT 'R|' || family_id || '|' || (value #>> '{}') FROM public.settings WHERE key = 'locale' AND family_id IN (${list});
${SNAPSHOT("S1")}
${MIGRATION}
${SNAPSHOT("S2")}
ROLLBACK;
`).split("\n");

  const languages = new Map(
    out.filter((l) => l.startsWith("R|")).map((l) => {
      const [, id, language] = l.split("|");
      return [id, language];
    }),
  );
  cases.forEach(([settings, want], i) => expect(languages.get(ids[i]), JSON.stringify(settings)).toBe(want));

  // The second run inserts nothing and rewrites nothing.
  const first = out.find((l) => l.startsWith("S1|"));
  expect(first).toBeTruthy();
  expect(out.find((l) => l.startsWith("S2|"))?.slice(3)).toBe(first!.slice(3));

  // ROLLBACK: nothing of the test is left, and every row that was there is unchanged.
  expect(psql(`SELECT count(*) FROM public.families WHERE id IN (${list});`)).toBe("0");
  const after = parseSnapshot(outside());
  for (const [family, row] of before) {
    if (after.has(family)) expect(after.get(family), family).toBe(row);
  }
});

test("the migration's countries are exactly COUNTRY_LANGUAGE's", () => {
  const listed = [...MIGRATION.matchAll(/IN \(([^)]*)\) THEN '(\w+)'/g)].flatMap(([, countries, language]) =>
    countries.split(",").map((c) => `${c.trim().replace(/'/g, "")}=${language}`),
  );
  expect(listed.sort()).toEqual(Object.entries(COUNTRY_LANGUAGE).map(([c, l]) => `${c}=${l}`).sort());
});
