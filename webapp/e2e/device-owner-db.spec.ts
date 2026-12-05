import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { acquireWholeDatabase, dbContainer, releaseWholeDatabase } from "./whole-database";

/**
 * devices.person_id (RFC-017 §8.2, migrations/077_device_owner.sql),
 * against the stack's database: the column and what deleting the person does
 * to it, that the migration runs again on the next boot without a change, and
 * the grants -- a family token can still write everything else about a device
 * (the heartbeat, a rename) but not who it belongs to, nor whether it is a wall
 * screen (116_device_removal_server_only.sql).
 *
 * In a family of its own, removed afterwards. Needs a running stack:
 * FAMILY_CODE says there is one (e2e.yml sets it).
 */

test.skip(!process.env.FAMILY_CODE, "needs FAMILY_CODE: a running stack");
test.describe.configure({ mode: "serial" });

const FAMILY = "c1a0de00-0017-4000-8000-00000000d001";
const OTHER_FAMILY = "c1a0de00-0017-4000-8000-00000000d002";
const CHILD = "c1a0de00-0017-4000-8000-00000000d0a1";
const DEVICE = "c1a0de00-0017-4000-8000-00000000d0e1";

function psql(sql: string, user = "postgres"): string {
  return execFileSync(
    "docker",
    ["exec", "-i", dbContainer(), "psql", "-U", user, "-d", "postgres", "-tA", "-q", "-v", "ON_ERROR_STOP=1"],
    { input: sql, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
  ).trim();
}

/** The statement as a family token runs it: the role and the family_id claim PostgREST sets. */
function asFamily(role: "authenticated" | "anon", family: string, sql: string): { ok: boolean; out: string } {
  try {
    const out = psql(`BEGIN;
      SELECT set_config('request.jwt.claims', '{"family_id":"${family}"}', true);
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
    DELETE FROM devices WHERE family_id IN ('${FAMILY}', '${OTHER_FAMILY}');
    DELETE FROM people WHERE family_id IN ('${FAMILY}', '${OTHER_FAMILY}');
    DELETE FROM families WHERE id IN ('${FAMILY}', '${OTHER_FAMILY}');`);
}

test.beforeAll(() => {
  purge();
  psql(`INSERT INTO families (id, name, join_code, setup_completed) VALUES ('${FAMILY}', 'claude-device-owner', 'CLAUDEDOWN1', true), ('${OTHER_FAMILY}', 'claude-device-owner-2', 'CLAUDEDOWN2', true);
    INSERT INTO people (id, family_id, name, is_child) VALUES ('${CHILD}', '${FAMILY}', 'claude-owner-kid', true);
    INSERT INTO devices (id, family_id, name, hardware_id) VALUES ('${DEVICE}', '${FAMILY}', 'claude-owner-phone', 'claude-owner-phone');`);
});

test.afterAll(() => {
  purge();
  expect(psql(`SELECT count(*) FROM families WHERE id IN ('${FAMILY}', '${OTHER_FAMILY}')`)).toBe("0");
});

test("the column: a nullable uuid that refers to people and is cleared when the person goes", () => {
  expect(psql(`SELECT data_type || '|' || is_nullable FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'devices' AND column_name = 'person_id'`)).toBe("uuid|YES");
  expect(psql(`SELECT confrelid::regclass::text || '|' || confdeltype::text FROM pg_constraint
    WHERE conrelid = 'public.devices'::regclass AND contype = 'f'
      AND conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.devices'::regclass AND attname = 'person_id')]::int2[]`))
    .toBe("people|n");

  psql(`UPDATE devices SET person_id = '${CHILD}' WHERE id = '${DEVICE}'`);
  psql(`SELECT set_config('kinboard.hard_delete', 'on', false); DELETE FROM people WHERE id = '${CHILD}';`);
  // The device stays, belonging to nobody.
  expect(psql(`SELECT name || '|' || COALESCE(person_id::text, 'null') FROM devices WHERE id = '${DEVICE}'`)).toBe("claude-owner-phone|null");
  psql(`INSERT INTO people (id, family_id, name, is_child) VALUES ('${CHILD}', '${FAMILY}', 'claude-owner-kid', true)`);
});

test("the grants migration runs again on the next boot and changes nothing", async () => {
  // 106_device_identifier_columns.sql sets every browser privilege on devices
  // from scratch (077's writes, narrowed, and the reads). Not 077 again: it
  // would hand the identifiers back to the browser until 106 ran, and a spec
  // running beside this one would see that.
  // 116_device_removal_server_only.sql after it, as on a boot: it takes the
  // delete and the kiosk switch back from the browser.
  const files = ["migrations/106_device_identifier_columns.sql", "migrations/116_device_removal_server_only.sql"]
    .map((f) => readFileSync(join(process.cwd(), "docker", f), "utf8"));
  const grants = () => psql(`SELECT string_agg(grantee || ':' || privilege_type || ':' || column_name, ',' ORDER BY grantee, privilege_type, column_name)
    FROM information_schema.column_privileges WHERE table_name = 'devices' AND grantee IN ('anon', 'authenticated')`)
    + "|" + psql(`SELECT has_table_privilege('authenticated', 'public.devices', 'DELETE')`);
  // Between 106 and 116 the browser holds DELETE and UPDATE (is_kiosk) again:
  // under the whole-database lock, so no spec asserting the privileges
  // (device-removal-db.spec.ts) runs in that window, and 116 always follows,
  // so the stack is left as migrate.sh leaves it, even when an assertion fails.
  await acquireWholeDatabase();
  try {
    const before = grants();
    try {
      for (const file of [...files, ...files]) psql(file);
    } finally {
      psql(files[1]);
    }
    expect(grants()).toBe(before);
  } finally {
    releaseWholeDatabase();
  }
});

// Written only by the server, like person_id: screen (085_device_screen.sql,
// POST /api/screen), so one screen cannot set another's size.
// layout_id (086_layouts.sql, written only by the server): which layout it shows.
// display_policy (099_device_display_policy.sql, PUT /api/devices/[id]/display): a wall screen's display rules.
const SERVER_WRITES = new Set(["person_id", "screen", "layout_id", "display_policy"]);
// is_kiosk (116_device_removal_server_only.sql, PUT /api/devices/[id]/kiosk):
// read by the browser, inserted with a new row as before, updated only by the server.
const SERVER_UPDATES = new Set(["is_kiosk"]);
// Neither read nor written by the browser (106_device_identifier_columns.sql):
// what the session routes check before they hand out a session.
const SERVER_ONLY = new Set(["hardware_id", "fingerprint", "fingerprint_history"]);

test("grants: a family token writes every column of a device but person_id, screen, layout_id, display_policy, is_kiosk (insert only) and the identifiers; anon nothing", () => {
  const cols = psql(`SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'devices' ORDER BY ordinal_position`).split("\n");
  expect(cols).toContain("person_id");
  expect(cols).toContain("hardware_id");
  for (const role of ["anon", "authenticated"]) {
    for (const col of cols) {
      const can = psql(`SELECT has_column_privilege('${role}', 'public.devices', '${col}', 'UPDATE')
        || '|' || has_column_privilege('${role}', 'public.devices', '${col}', 'INSERT')
        || '|' || has_column_privilege('${role}', 'public.devices', '${col}', 'SELECT')`);
      const want = role === "anon" || SERVER_ONLY.has(col) ? "false|false|false"
        : SERVER_WRITES.has(col) ? "false|false|true"
        : SERVER_UPDATES.has(col) ? "false|true|true" : "true|true|true";
      expect(can, `${role} ${col}`).toBe(want);
    }
    // Not through a table-level grant either.
    expect(psql(`SELECT has_table_privilege('${role}', 'public.devices', 'UPDATE')
      || '|' || has_table_privilege('${role}', 'public.devices', 'INSERT')
      || '|' || has_table_privilege('${role}', 'public.devices', 'SELECT')`), role).toBe("false|false|false");
  }
  // RLS is still on, with the family scope policy.
  expect(psql(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.devices'::regclass`)).toBe("t");
  expect(psql(`SELECT count(*) FROM pg_policies WHERE tablename = 'devices' AND policyname = 'devices_family_scope'`)).toBe("1");
});

test("a family token: the heartbeat and a rename still write; who it belongs to does not", () => {
  const beat = asFamily("authenticated", FAMILY,
    `UPDATE devices SET last_seen = now(), name = 'claude-owner-phone' WHERE id = '${DEVICE}' RETURNING id;`);
  expect(beat.ok, beat.out).toBe(true);
  expect(beat.out).toContain(DEVICE);

  const claim = asFamily("authenticated", FAMILY, `UPDATE devices SET person_id = '${CHILD}' WHERE id = '${DEVICE}';`);
  expect(claim.ok).toBe(false);
  expect(claim.out).toContain("permission denied for table devices");

  const clear = asFamily("authenticated", FAMILY, `UPDATE devices SET person_id = NULL WHERE id = '${DEVICE}';`);
  expect(clear.ok).toBe(false);
  expect(clear.out).toContain("permission denied");

  const register = asFamily("authenticated", FAMILY,
    `INSERT INTO devices (family_id, name, person_id) VALUES ('${FAMILY}', 'claude-owner-new', '${CHILD}');`);
  expect(register.ok).toBe(false);
  expect(register.out).toContain("permission denied");

  // Registering a device the old way, without an owner, still works.
  const plain = asFamily("authenticated", FAMILY,
    `INSERT INTO devices (family_id, name, user_agent) VALUES ('${FAMILY}', 'claude-owner-new', 'e2e') RETURNING name;`);
  expect(plain.ok, plain.out).toBe(true);

  // And the family scope still holds for what the token may write.
  const foreign = asFamily("authenticated", OTHER_FAMILY, `UPDATE devices SET name = 'x' WHERE id = '${DEVICE}' RETURNING id;`);
  expect(foreign.ok, foreign.out).toBe(true);
  expect(foreign.out).not.toContain(DEVICE);
  expect(psql(`SELECT COALESCE(person_id::text, 'null') FROM devices WHERE id = '${DEVICE}'`)).toBe("null");
});
