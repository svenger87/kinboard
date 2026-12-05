import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { acquireWholeDatabase, dbContainer, releaseWholeDatabase } from "./whole-database";

/**
 * Removing a screen and switching it to a wall screen are the server's
 * (migrations/116_device_removal_server_only.sql): a family token -- any
 * screen of the household -- can no longer delete a device or write
 * is_kiosk, and still writes what it writes about itself: the heartbeat, a
 * rename, the presence-sensor switch.
 *
 * Against the stack's database, in families of their own, removed afterwards.
 * Needs a running stack: FAMILY_CODE says there is one (e2e.yml sets it).
 */

test.skip(!process.env.FAMILY_CODE, "needs FAMILY_CODE: a running stack");
test.describe.configure({ mode: "serial" });

// The privileges are the whole database's, not this file's: another spec
// re-running 106_device_identifier_columns.sql (device-owner-db.spec.ts)
// grants DELETE and UPDATE (is_kiosk) back until it has re-run 116 too. So
// every test holds the whole-database lock, and applies 116 itself first, as
// migrate.sh would after 106: what it asserts is the state 116 leaves,
// whichever spec ran before it.
const MIGRATION = readFileSync(join(process.cwd(), "docker", "migrations", "116_device_removal_server_only.sql"), "utf8");
test.beforeEach(acquireWholeDatabase);
test.beforeEach(() => {
  psql(MIGRATION);
});
test.afterEach(releaseWholeDatabase);

const FAMILY = "c1a0de00-0116-4000-8000-00000000f001";
const KITCHEN = "c1a0de00-0116-4000-8000-00000000a001";
const PHONE = "c1a0de00-0116-4000-8000-00000000b001";

function psql(sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-v", "ON_ERROR_STOP=1"],
    { input: sql, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
  ).trim();
}

/** The statement as a family token runs it: the role and the family_id claim PostgREST sets. */
function asFamily(role: "authenticated" | "anon", sql: string): { ok: boolean; out: string } {
  try {
    const out = psql(`BEGIN;
      SELECT set_config('request.jwt.claims', '{"family_id":"${FAMILY}"}', true);
      SET LOCAL ROLE ${role};
      ${sql}
      COMMIT;`);
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: String((e as { stderr?: string }).stderr ?? e) };
  }
}

function purge() {
  psql(`SELECT set_config('kinboard.hard_delete', 'on', false);
    DELETE FROM devices WHERE family_id = '${FAMILY}';
    DELETE FROM families WHERE id = '${FAMILY}';`);
}

const kiosk = () => psql(`SELECT is_kiosk FROM devices WHERE id = '${KITCHEN}'`);
const count = () => psql(`SELECT count(*) FROM devices WHERE family_id = '${FAMILY}'`);

test.beforeAll(() => {
  purge();
  psql(`INSERT INTO families (id, name, join_code, setup_completed) VALUES ('${FAMILY}', 'claude-device-pin', 'CLAUDEDPIN1', true);
    INSERT INTO devices (id, family_id, name, hardware_id, is_kiosk) VALUES
      ('${KITCHEN}', '${FAMILY}', 'claude-device-pin-kitchen', 'claude-device-pin-kitchen', true),
      ('${PHONE}', '${FAMILY}', 'claude-device-pin-phone', 'claude-device-pin-phone', false);`);
});

test.afterAll(() => {
  purge();
  expect(psql(`SELECT count(*) FROM families WHERE id = '${FAMILY}'`)).toBe("0");
});

test("the privileges: no DELETE on devices and no UPDATE of is_kiosk for either browser role", () => {
  for (const role of ["anon", "authenticated"]) {
    expect(psql(`SELECT has_table_privilege('${role}', 'public.devices', 'DELETE')`), `${role} DELETE`).toBe("f");
    expect(psql(`SELECT has_column_privilege('${role}', 'public.devices', 'is_kiosk', 'UPDATE')`), `${role} is_kiosk`).toBe("f");
  }
  // The browser still reads it, and still writes its heartbeat, name and sensor switch.
  for (const [col, priv] of [["is_kiosk", "SELECT"], ["last_seen", "UPDATE"], ["name", "UPDATE"], ["has_presence_sensor", "UPDATE"]]) {
    expect(psql(`SELECT has_column_privilege('authenticated', 'public.devices', '${col}', '${priv}')`), `${col} ${priv}`).toBe("t");
  }
});

test("a family token cannot remove another screen of its family", () => {
  const del = asFamily("authenticated", `DELETE FROM devices WHERE id = '${KITCHEN}';`);
  expect(del.ok).toBe(false);
  expect(del.out).toContain("permission denied for table devices");
  // Nor itself: that goes through the route as well.
  const self = asFamily("authenticated", `DELETE FROM devices WHERE id = '${PHONE}';`);
  expect(self.ok).toBe(false);
  expect(count()).toBe("2");
});

test("a family token cannot switch a wall screen off being one, or on", () => {
  const off = asFamily("authenticated", `UPDATE devices SET is_kiosk = false WHERE id = '${KITCHEN}';`);
  expect(off.ok).toBe(false);
  expect(off.out).toContain("permission denied for table devices");
  expect(kiosk()).toBe("t");
  const on = asFamily("authenticated", `UPDATE devices SET is_kiosk = true WHERE id = '${PHONE}';`);
  expect(on.ok).toBe(false);
});

test("a family token still writes its heartbeat, a rename and the sensor switch", () => {
  const beat = asFamily("authenticated",
    `UPDATE devices SET last_seen = now() WHERE id = '${PHONE}' RETURNING id;`);
  expect(beat.ok, beat.out).toBe(true);
  expect(beat.out).toContain(PHONE);
  const rename = asFamily("authenticated",
    `UPDATE devices SET name = 'claude-device-pin-kitchen', has_presence_sensor = true WHERE id = '${KITCHEN}' RETURNING id;`);
  expect(rename.ok, rename.out).toBe(true);
  expect(rename.out).toContain(KITCHEN);
});

test("the migration runs again and changes nothing", () => {
  const file = MIGRATION;
  const grants = () => psql(`SELECT string_agg(grantee || ':' || privilege_type || ':' || column_name, ',' ORDER BY grantee, privilege_type, column_name)
    FROM information_schema.column_privileges WHERE table_name = 'devices' AND grantee IN ('anon', 'authenticated')`)
    + "|" + psql(`SELECT has_table_privilege('authenticated', 'public.devices', 'DELETE')`);
  const before = grants();
  psql(file);
  psql(file);
  expect(grants()).toBe(before);
});
