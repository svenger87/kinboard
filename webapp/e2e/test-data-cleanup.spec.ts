import { expect, test } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Stack specs run in parallel against one database, and every spec's test
 * rows carry a prefix of their own (README → Writing a spec). A cleanup that
 * deletes by the bare `claude-` or `e2e-` prefix removes the rows of every
 * spec running beside it: mcp-oauth-flow, assistant-actions-live and
 * assistant-coverage-live each ran `DELETE FROM devices WHERE hardware_id
 * LIKE 'claude-%'` in afterAll, signing out whatever device a sibling spec
 * had just joined.
 */

/** Deletes in `src` whose LIKE pattern is only the shared prefix: `'claude-%'`, `'e2e%'`, … */
function broadDeletes(src: string): string[] {
  const found: string[] = [];
  for (const m of src.matchAll(/\bDELETE\s+FROM\s+[\w.]+[^;]*?\bLIKE\s+'((?:claude|e2e)-?%)'/gi)) {
    found.push(`DELETE FROM … LIKE '${m[1]}'`);
  }
  return found;
}

const E2E = __dirname;
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((entry) => {
    if (entry === "node_modules" || entry === "results") return [];
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? files(full) : /\.(ts|mjs|js)$/.test(entry) ? [full] : [];
  });

test("no spec or helper deletes test rows by the bare shared prefix", () => {
  const broad: string[] = [];
  for (const file of files(E2E)) {
    if (file === __filename) continue; // its own examples below
    for (const hit of broadDeletes(readFileSync(file, "utf8"))) broad.push(`${relative(E2E, file)}: ${hit}`);
  }
  expect(broad, "delete by the spec's own prefix (claude-<spec>- or e2e-<spec>-), never the shared one").toEqual([]);
});

test("the scan finds a broad delete in every form, and leaves a spec's own prefix alone", () => {
  expect(broadDeletes(`psql("DELETE FROM devices WHERE hardware_id LIKE 'claude-%'");`)).toHaveLength(1);
  expect(broadDeletes("psql(`DELETE FROM families\n  WHERE name LIKE 'e2e-%'`);")).toHaveLength(1);
  expect(broadDeletes(`psql("delete from public.devices where name like 'claude%'");`)).toHaveLength(1);
  expect(broadDeletes(`psql(\`DELETE FROM school_holidays WHERE family_id = '\${f}' AND (source = 'x' OR name LIKE 'claude-%')\`);`)).toHaveLength(1);

  expect(broadDeletes(`psql("DELETE FROM devices WHERE hardware_id LIKE 'claude-mcp-%'");`)).toEqual([]);
  expect(broadDeletes("psql(`DELETE FROM devices WHERE hardware_id LIKE '${P}%'`);")).toEqual([]);
  expect(broadDeletes(`psql("SELECT count(*) FROM families WHERE name NOT LIKE 'claude-%'");`)).toEqual([]);
});
