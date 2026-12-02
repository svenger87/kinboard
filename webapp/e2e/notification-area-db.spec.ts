import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { DB_CONTAINER, SKIP_WITHOUT_DATABASE, dbContainer } from "./whole-database";

/**
 * The notification area's table against the running database (migration
 * 104, RFC-026 §6): a device reads and marks its own rows and nothing else --
 * not another device's of the same family, not another family's, not with a
 * token that names no device or a malformed one -- and the browser roles can
 * neither write a row nor change one beyond its read state. Each test runs
 * as the browser's role (`authenticated` with the claims PostgREST sets from
 * the token) inside BEGIN ... ROLLBACK and leaves nothing behind.
 *
 * TIEDENWERK_SQL_PRELUDE (a file) is run after BEGIN first, as in
 * desktop-notifications-db.spec.ts: the migrations a dev database lacks.
 */

test.skip(SKIP_WITHOUT_DATABASE, "no database container reachable, and no FAMILY_CODE promising a stack");

const prelude = process.env.TIEDENWERK_SQL_PRELUDE ? readFileSync(process.env.TIEDENWERK_SQL_PRELUDE, "utf8") : "";

function psql(sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-v", "ON_ERROR_STOP=1"],
    { input: `BEGIN;\n${prelude}\n${sql}\nROLLBACK;\n`, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
  ).trim();
}

const OWN = "0f0f0f0f-0000-4000-8000-00000000ae01";
const OTHER = "0f0f0f0f-0000-4000-8000-00000000ae02";
const PHONE = "0f0f0f0f-0000-4000-8000-00000000ae11";
const WALL = "0f0f0f0f-0000-4000-8000-00000000ae12";
const THEIRS = "0f0f0f0f-0000-4000-8000-00000000ae13";

const seed = `
  INSERT INTO families (id, name, join_code) VALUES
    ('${OWN}', 'claude-area-own', 'CLAR' || upper(substr(md5(random()::text), 1, 6))),
    ('${OTHER}', 'claude-area-other', 'CLAR' || upper(substr(md5(random()::text), 1, 6)));
  INSERT INTO devices (id, family_id, name, hardware_id, is_kiosk) VALUES
    ('${PHONE}', '${OWN}', 'claude-area-phone', 'claude-area-phone', false),
    ('${WALL}', '${OWN}', 'claude-area-wall', 'claude-area-wall', true),
    ('${THEIRS}', '${OTHER}', 'claude-area-theirs', 'claude-area-theirs', false);
  INSERT INTO device_notifications (family_id, device_id, title, url) VALUES
    ('${OWN}', '${PHONE}', 'phone-reward', '/settings/creatures'),
    ('${OWN}', '${PHONE}', 'phone-milk', '/shopping'),
    ('${OWN}', '${WALL}', 'wall-milk', '/shopping'),
    ('${OTHER}', '${THEIRS}', 'theirs-dentist', '/calendar');`;

/** The browser's role, with the claims a token for `family` and `device` gives it. */
const as = (family: string | null, device: string | null | undefined, extra = "") => {
  const claims: Record<string, string> = { role: "authenticated" };
  if (family) claims.family_id = family;
  if (device !== undefined && device !== null) claims.device_id = device;
  return `SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claims', '${JSON.stringify({ ...claims }).replace(/'/g, "''")}', true);
    ${extra}`;
};

const seen = (label: string) =>
  `SELECT '${label}:' || coalesce(string_agg(title, ',' ORDER BY title), '') FROM device_notifications;`;

test("a device reads its own notifications and none of another device's in the same family", () => {
  expect(DB_CONTAINER).not.toBeNull();
  const phone = psql(`${seed}\n${as(OWN, PHONE)}\n${seen("phone")}`);
  expect(phone).toContain("phone:phone-milk,phone-reward");
  // The shared wall screen sees only what was sent to it: a parent's reward
  // request on the phone stays on the phone.
  const wall = psql(`${seed}\n${as(OWN, WALL)}\n${seen("wall")}`);
  expect(wall).toContain("wall:wall-milk");
  expect(wall).not.toContain("phone-");
});

test("another family reads none of them, also by naming one of this family's devices", () => {
  const theirs = psql(`${seed}\n${as(OTHER, THEIRS)}\n${seen("theirs")}`);
  expect(theirs).toContain("theirs:theirs-dentist");
  expect(theirs).not.toContain("phone-");
  expect(theirs).not.toContain("wall-");
  // Their family with our phone's id, and our family with their device's.
  expect(psql(`${seed}\n${as(OTHER, PHONE)}\n${seen("cross")}`)).toMatch(/cross:$/m);
  expect(psql(`${seed}\n${as(OWN, THEIRS)}\n${seen("mixed")}`)).toMatch(/mixed:$/m);
});

test("a token that names no device, or not a device id, reads nothing (and fails nothing)", () => {
  expect(psql(`${seed}\n${as(OWN, null)}\n${seen("nodevice")}`)).toMatch(/nodevice:$/m);
  expect(psql(`${seed}\n${as(OWN, "not-a-uuid")}\n${seen("malformed")}`)).toMatch(/malformed:$/m);
  expect(psql(`${seed}\n${as(null, PHONE)}\n${seen("nofamily")}`)).toMatch(/nofamily:$/m);
  // The bare anon key has no grant at all: refused, not merely empty (the grants test).
});

test("a device marks its own notifications read, and none of another device's", () => {
  const out = psql(`${seed}
    ${as(OWN, PHONE)}
    WITH m AS (UPDATE device_notifications SET read_at = now() WHERE read_at IS NULL RETURNING title)
      SELECT 'marked:' || coalesce(string_agg(title, ',' ORDER BY title), '') FROM m;
    WITH m AS (UPDATE device_notifications SET read_at = now() WHERE device_id = '${WALL}' RETURNING title)
      SELECT 'wall-marked:' || count(*) FROM m;
    RESET ROLE;
    SELECT 'unread:' || string_agg(title, ',' ORDER BY title) FROM device_notifications WHERE read_at IS NULL;`);
  expect(out).toContain("marked:phone-milk,phone-reward");
  expect(out).toContain("wall-marked:0");
  expect(out).toContain("unread:theirs-dentist,wall-milk");
});

test("the browser roles cannot write a notification, rewrite one, or delete one", () => {
  const refused = (label: string, statement: string) => `
    DO $$ BEGIN
      ${statement};
      RAISE EXCEPTION '${label} was allowed';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END $$;
    SELECT '${label}:refused';`;
  const out = psql(`${seed}
    ${as(OWN, PHONE)}
    ${refused("insert", `INSERT INTO device_notifications (family_id, device_id, title) VALUES ('${OWN}', '${PHONE}', 'forged')`)}
    ${refused("retitle", `UPDATE device_notifications SET title = 'changed' WHERE device_id = '${PHONE}'`)}
    ${refused("move", `UPDATE device_notifications SET device_id = '${WALL}' WHERE device_id = '${PHONE}'`)}
    ${refused("delete", `DELETE FROM device_notifications WHERE device_id = '${PHONE}'`)}`);
  for (const label of ["insert", "retitle", "move", "delete"]) expect(out).toContain(`${label}:refused`);
});

test("grants: SELECT and read_at for the browser's role, nothing for anon", () => {
  const out = psql(`
    SELECT r || ':' || has_table_privilege(r, 'public.device_notifications', 'SELECT')
              || ':' || has_table_privilege(r, 'public.device_notifications', 'INSERT')
              || ':' || has_table_privilege(r, 'public.device_notifications', 'DELETE')
              || ':' || has_column_privilege(r, 'public.device_notifications', 'read_at', 'UPDATE')
              || ':' || has_column_privilege(r, 'public.device_notifications', 'title', 'UPDATE')
      FROM unnest(ARRAY['anon','authenticated']) r ORDER BY 1;`);
  expect(out.split("\n")).toEqual(["anon:false:false:false:false:false", "authenticated:true:false:false:true:false"]);
});

test("a removed device takes its notifications along; the change feed announces the table", () => {
  const out = psql(`${seed}
    DELETE FROM devices WHERE id = '${PHONE}';
    SELECT 'left:' || count(*) FROM device_notifications WHERE device_id = '${PHONE}';
    SELECT 'feed:' || count(*) FROM pg_trigger WHERE tgrelid = 'public.device_notifications'::regclass
       AND tgname = 'tiedenwerk_change_feed' AND NOT tgisinternal;`);
  expect(out).toContain("left:0");
  expect(out).toContain("feed:1");
});
