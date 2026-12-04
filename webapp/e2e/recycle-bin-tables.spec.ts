import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { RECYCLABLE } from "../src/lib/recycle-bin";
import { SKIP_WITHOUT_DATABASE, dbContainer } from "./whole-database";

/**
 * The recyclable tables are named in three places that must agree:
 * RECYCLABLE in lib/recycle-bin.ts (what the bin lists and restores), the
 * arrays in migrations/056_soft_delete.sql (the column, the trigger, the
 * policy, the purges), and purge_deleted() as the database holds it.
 *
 * A table with a trigger but no RECYCLABLE entry collects deleted rows the bin
 * never shows; an entry without a trigger offers to restore rows that are
 * really gone; a table purge_deleted() does not accept cannot be emptied.
 */

const SQL = readFileSync(resolve(__dirname, "../docker/migrations/056_soft_delete.sql"), "utf8");
const KEYS = Object.keys(RECYCLABLE).sort();

/** The quoted names in a SQL list such as ARRAY['a', 'b'] or IN ('a', 'b'). */
const names = (list: string) => [...list.matchAll(/'(\w+)'/g)].map((m) => m[1]).sort();

test("056's column, trigger and policy arrays name exactly RECYCLABLE", () => {
  const arrays = [...SQL.matchAll(/FOREACH t IN ARRAY ARRAY\[([^\]]*)\]/g)].map((m) => names(m[1]));
  // Columns, triggers, policies — and purge_expired's family-scoped list and
  // 3b's two owner-scoped tables, checked below.
  expect(arrays.length).toBe(5);
  const full = arrays.filter((a) => a.length === KEYS.length);
  expect(full).toHaveLength(3);
  for (const a of full) expect(a).toEqual(KEYS);
});

test("purge_deleted() in 056 accepts exactly RECYCLABLE", () => {
  const m = SQL.match(/IF p_table NOT IN \(([^)]*)\)/);
  expect(m, "purge_deleted's table list").not.toBeNull();
  expect(names(m![1])).toEqual(KEYS);
});

test("purge_expired() in 056 sweeps every RECYCLABLE table", () => {
  const body = SQL.slice(SQL.indexOf("FUNCTION public.purge_expired()"));
  const loop = body.match(/FOREACH t IN ARRAY ARRAY\[([^\]]*)\]/);
  expect(loop).not.toBeNull();
  const direct = names(loop![1]);
  // The loop deletes by family_id; the rest reach their family through a parent.
  expect(direct).toEqual(KEYS.filter((k) => RECYCLABLE[k as keyof typeof RECYCLABLE].scope === "family_id"));
  const viaParent = [...body.matchAll(/DELETE FROM public\.(\w+) \w+\s+USING/g)].map((x) => x[1]).sort();
  expect(viaParent).toEqual(KEYS.filter((k) => RECYCLABLE[k as keyof typeof RECYCLABLE].scope !== "family_id"));
});

test.describe("the live database", () => {
  test.skip(SKIP_WITHOUT_DATABASE, "needs a running database");

  const psql = (sql: string) =>
    execFileSync("docker", ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-c", sql], { encoding: "utf8" }).trim();

  test("the soft-delete trigger sits on exactly RECYCLABLE", () => {
    const tables = psql(
      "SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid " +
        "WHERE p.proname = 'soft_delete' AND NOT t.tgisinternal ORDER BY 1",
    ).split("\n").filter(Boolean);
    expect(tables).toEqual(KEYS);
  });

  test("purge_deleted() as the database holds it accepts exactly RECYCLABLE", () => {
    const src = psql("SELECT prosrc FROM pg_proc WHERE proname = 'purge_deleted'");
    const m = src.match(/IF p_table NOT IN \(([^)]*)\)/);
    expect(m, "purge_deleted's table list").not.toBeNull();
    expect(names(m![1])).toEqual(KEYS);
  });
});
