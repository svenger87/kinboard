import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { RECYCLABLE } from "../src/lib/recycle-bin";

/**
 * Every server-side reader of a recyclable table leaves the recycle bin out.
 *
 * A delete in one of these tables is a soft delete
 * (`docker/migrations/056_soft_delete.sql`): the row stays, with deleted_at
 * set, and the row-level policy hides it from a screen's token. The service
 * role bypasses that policy, so a server reader sees the bin unless it says
 * otherwise — and a binned birthday kept sending its push reminder, a binned
 * goal stayed on a child's page, a binned child kept being paid.
 *
 * So: in server code (src/app/api and src/lib, minus anything that runs in
 * the browser under the policy), every `.from("<recyclable>").select(…)`
 * chain mentions deleted_at — `.is("deleted_at", null)`, an embedded
 * `people.deleted_at`, or a deliberate `.not("deleted_at", "is", null)` —
 * or is on ALLOWED below with the reason it reads the bin on purpose.
 */

const SRC = resolve(__dirname, "../src");
const TABLES = Object.keys(RECYCLABLE);

/** Readers that see binned rows on purpose. `match` is a piece of the chain, whitespace collapsed. */
const ALLOWED: { file: string; table: string; match: string; reason: string }[] = [
  {
    file: "app/api/export/route.ts", table: "*", match: '.eq("family_id", familyId).order("id").range(from, to)',
    reason: "the family export carries the bin as well, deleted_at included, so an import brings it back as binned",
  },
  {
    file: "app/api/cron/process-notifications/route.ts", table: "people", match: '.eq("is_child", true)',
    reason: "which devices are a child's: leaving a binned child out would send a parents-only push to that child's device",
  },
  {
    file: "app/api/calendar/series/route.ts", table: "people", match: '.eq("id", input.value.fields.personId)',
    reason: "checks that a person id belongs to the family; a binned person comes back on restore with their events",
  },
  {
    file: "app/api/calendar/series/[id]/route.ts", table: "people", match: '.eq("id", input.value.fields.personId)',
    reason: "the same check on an edit, which must not fail over a person who is in the bin",
  },
  {
    file: "app/api/pocket-money/accounts/[id]/goals/route.ts", table: "pocket_money_goals", match: '.select("position")',
    reason: "the next position counts binned goals, so one restored later does not share its place",
  },
  {
    file: "app/api/pocket-money/goals/[id]/route.ts", table: "pocket_money_goals", match: '.select("account_id")',
    reason: "the account of a goal whose ownership rowInFamily has just checked",
  },
  {
    file: "app/api/setup/state/route.ts", table: "people", match: '.select("id", { count: "exact", head: true })',
    reason: "whether the family was ever set up; putting everyone in the bin must not restart the setup wizard",
  },
  {
    file: "lib/attention/signals.ts", table: "people", match: '.select("id, name")',
    reason: "names by id for items that name a person; a binned person keeps their name",
  },
  {
    file: "lib/notifications/rewards.ts", table: "people", match: '.select("name").eq("id", redemption.person_id)',
    reason: "the name on a push about a redemption that already exists",
  },
];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return walk(p);
    return /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

/**
 * The text of the call chain starting at `start`: up to a `;` or `,` at its
 * own depth, or the bracket that closes around it. Strings are skipped
 * whole and comments dropped, so a comment that mentions deleted_at (or has
 * a semicolon in it) does not count.
 */
export function chainAt(src: string, start: number): string {
  let depth = 0;
  let out = "";
  let quote: string | null = null;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      out += c;
      if (c === "\\") { out += src[++i] ?? ""; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (src.startsWith("//", i)) { const nl = src.indexOf("\n", i); i = nl < 0 ? src.length : nl - 1; continue; }
    if (src.startsWith("/*", i)) { const end = src.indexOf("*/", i); i = end < 0 ? src.length : end + 1; continue; }
    if (c === '"' || c === "'" || c === "`") { quote = c; out += c; continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) { depth--; if (depth < 0) break; }
    else if (depth === 0 && (c === ";" || c === ",")) break;
    out += c;
  }
  return out.replace(/\s+/g, " ").replace(/\s*\.\s*/g, ".").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");
}

/** Every unfiltered `.from("<recyclable>").select(…)` chain in one file's source. */
export function unfilteredReaders(src: string): { table: string; line: number; chain: string }[] {
  const found: { table: string; line: number; chain: string }[] = [];
  const re = /\.from\(\s*["'](\w+)["']\s*\)/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    if (!TABLES.includes(m[1])) continue;
    const chain = chainAt(src, m.index);
    if (!/^\.from\([^)]*\)\.select\(/.test(chain)) continue; // a write, not a read
    if (chain.includes("deleted_at")) continue;
    found.push({ table: m[1], line: src.slice(0, m.index).split("\n").length, chain });
  }
  return found;
}

function serverFiles(): { rel: string; src: string }[] {
  return walk(SRC)
    .map((p) => ({ rel: relative(SRC, p).split("\\").join("/"), src: readFileSync(p, "utf8") }))
    .filter(({ rel }) => rel.startsWith("app/api/") || rel.startsWith("lib/"))
    // Browser code reads under the policy, which already hides the bin.
    .filter(({ src }) => !src.includes('"use client"') && !src.includes("@/lib/db/client"));
}

test("the scanner flags an unfiltered reader and passes a filtered one", () => {
  expect(unfilteredReaders('await db.from("todos").select("*").eq("family_id", f);')).toHaveLength(1);
  expect(unfilteredReaders('await db.from("todos").select("*").eq("family_id", f).is("deleted_at", null);')).toEqual([]);
  // A comment naming deleted_at is not a filter.
  expect(unfilteredReaders('await db.from("notes")\n  // deleted_at is fine; really\n  .select("id");')).toHaveLength(1);
  // A write is not a reader; a table outside the bin is not checked.
  expect(unfilteredReaders('await db.from("todos").update({ a: 1 }).eq("id", i).select();')).toEqual([]);
  expect(unfilteredReaders('await db.from("events").select("*");')).toEqual([]);
  // Inside Promise.all, the chain ends at its comma.
  expect(unfilteredReaders('Promise.all([db.from("people").select("id"), db.from("x").is("deleted_at", null)]);')).toHaveLength(1);
});

test("every server reader of a recyclable table filters deleted_at, or says why not", () => {
  const files = serverFiles();
  expect(files.length, "the walk found the server code").toBeGreaterThan(100);

  const used = new Set<number>();
  const offenders: string[] = [];
  let readers = 0;
  for (const { rel, src } of files) {
    readers += (src.match(/\.from\(\s*["'](birthdays|notes|todos|people|recipes)["']\s*\)\s*\.select\(/g) ?? []).length;
    for (const hit of unfilteredReaders(src)) {
      const i = ALLOWED.findIndex((a) => a.file === rel && (a.table === "*" || a.table === hit.table) && hit.chain.includes(a.match));
      if (i >= 0) { used.add(i); continue; }
      offenders.push(`${rel}:${hit.line} ${hit.table}: ${hit.chain.slice(0, 140)}`);
    }
  }
  // Not vacuous: there are plenty of readers to check.
  expect(readers).toBeGreaterThan(20);
  expect(offenders, "add .is(\"deleted_at\", null), or an ALLOWED entry with the reason").toEqual([]);

  // An entry that no longer matches anything is a hole waiting to happen.
  const stale = ALLOWED.filter((_, i) => !used.has(i)).map((a) => `${a.file} ${a.table} ${a.match}`);
  expect(stale, "ALLOWED entries that match no reader any more").toEqual([]);
});
