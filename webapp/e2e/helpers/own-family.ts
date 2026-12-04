import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dbContainer } from "../whole-database";

/**
 * A family of the spec's own, made straight in the database, for a stack
 * spec that changes something family-wide: "Allow AI assistants", the
 * settings PIN, the Home Assistant connection.
 *
 * Specs run in parallel against one database, and the CI stack has one
 * family (DEMO01) that every other spec reads. A spec that switches its
 * assistants off, sets its first PIN or swaps its Home Assistant settings
 * pulls the ground from under every sibling running at that moment, however
 * carefully it puts things back afterwards.
 *
 * Unlike throwaway-family.ts this needs no browser and no server started
 * with TIEDENWERK_ALLOW_NEW_FAMILIES: the row is inserted directly, finished
 * with setup, and joined like any other family with the code it returns.
 *
 * Name it `e2e-<spec>-` (README → Writing a spec): ownFamily("e2e-mcp-oauth-flow-").
 */
export interface OwnFamily {
  id: string;
  name: string;
  /** Its join code. Made up here, so printing it gives nothing away. */
  joinCode: string;
}

const psql = (sql: string): string =>
  execFileSync("docker", ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-c", sql], {
    encoding: "utf8",
  }).trim();

const quoted = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** Make the family `<prefix>family`, after removing any left by an interrupted run. */
export function createOwnFamily(prefix: string): OwnFamily {
  if (!/^e2e-[a-z0-9-]+-$/.test(prefix)) throw new Error(`own family prefix "${prefix}": use e2e-<spec>-`);
  deleteOwnFamilies(prefix);
  const name = `${prefix}family`;
  const joinCode = `E2${randomBytes(4).toString("hex").toUpperCase()}`;
  const id = psql(
    `INSERT INTO families (name, join_code, setup_completed) VALUES (${quoted(name)}, ${quoted(joinCode)}, true) RETURNING id`,
  ).split("\n")[0];
  return { id, name, joinCode };
}

/**
 * Remove every family named `<prefix>…`, and with it its devices, settings,
 * secrets and rows. The tables with a recycle bin take two deletes: the
 * first only bins the row (the soft-delete trigger), the second purges it.
 */
export function deleteOwnFamilies(prefix: string): void {
  const ids = psql(`SELECT string_agg(quote_literal(id::text), ',') FROM families WHERE name LIKE ${quoted(`${prefix}%`)}`);
  if (!ids) return;
  for (let i = 0; i < 2; i++) {
    for (const table of ["todos", "notes", "birthdays", "recipes", "people"]) {
      psql(`DELETE FROM ${table} WHERE family_id IN (${ids})`);
    }
    psql(`DELETE FROM pocket_money_goals WHERE account_id IN (SELECT id FROM pocket_money_accounts WHERE family_id IN (${ids}))`);
    psql(`DELETE FROM meal_plan_entries WHERE meal_plan_id IN (SELECT id FROM meal_plans WHERE family_id IN (${ids}))`);
  }
  psql(`DELETE FROM families WHERE id IN (${ids})`);
}
