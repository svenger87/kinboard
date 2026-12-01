import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { DB_CONTAINER, SKIP_WITHOUT_DATABASE, dbContainer } from "./whole-database";

/**
 * The desktop app's outbox against the running database (migration 101,
 * RFC-025 §14): what the claim function hands a device, and what it never
 * does -- hand a notification out twice, to another family, to a device
 * whose switch is off, or after the device was removed. Plus: the browser
 * roles cannot reach any of it, and a VAPID key change leaves desktop rows
 * alone. Each test runs inside BEGIN ... ROLLBACK and leaves nothing behind.
 *
 * TIEDENWERK_SQL_PRELUDE (a file) is run after BEGIN first: on a dev stack
 * whose database is behind main, the migrations it lacks, so these run there
 * too without migrating it for good. CI's stack is migrated already.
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

const OWN = "0f0f0f0f-0000-4000-8000-00000000de01";
const OTHER = "0f0f0f0f-0000-4000-8000-00000000de02";
const PC = "0f0f0f0f-0000-4000-8000-00000000de11";
const LAPTOP = "0f0f0f0f-0000-4000-8000-00000000de12";
const THEIRS = "0f0f0f0f-0000-4000-8000-00000000de13";

const seed = `
  INSERT INTO families (id, name, join_code) VALUES
    ('${OWN}', 'claude-desktop-own', 'CLDN' || upper(substr(md5(random()::text), 1, 6))),
    ('${OTHER}', 'claude-desktop-other', 'CLDN' || upper(substr(md5(random()::text), 1, 6)));
  INSERT INTO devices (id, family_id, name, hardware_id) VALUES
    ('${PC}', '${OWN}', 'claude-desktop-pc', 'claude-desktop-pc'),
    ('${LAPTOP}', '${OWN}', 'claude-desktop-laptop', 'claude-desktop-laptop'),
    ('${THEIRS}', '${OTHER}', 'claude-desktop-theirs', 'claude-desktop-theirs');
  INSERT INTO push_subscriptions (device_id, family_id, endpoint, p256dh_key, auth_key, is_active) VALUES
    ('${PC}', '${OWN}', 'tiedenwerk-desktop:${PC}', '', '', true),
    ('${LAPTOP}', '${OWN}', 'tiedenwerk-desktop:${LAPTOP}', '', '', false),
    ('${THEIRS}', '${OTHER}', 'tiedenwerk-desktop:${THEIRS}', '', '', true);
  INSERT INTO tiedenwerk.desktop_notifications (family_id, device_id, title, url, created_at) VALUES
    ('${OWN}', '${PC}', 'milk', '/einkaufen', now() - interval '2 minutes'),
    ('${OWN}', '${PC}', 'dentist', '/calendar', now() - interval '1 minute'),
    ('${OWN}', '${PC}', 'yesterday', '/', now() - interval '3 hours'),
    ('${OWN}', '${LAPTOP}', 'for the laptop', '/', now()),
    ('${OTHER}', '${THEIRS}', 'theirs', '/', now());`;

const claim = (label: string, family: string, device: string) =>
  `SELECT '${label}:' || coalesce(string_agg(title, ',' ORDER BY created_at), '') FROM tiedenwerk.desktop_notifications_claim('${family}', '${device}');`;

test("a device gets what waits for it once, oldest first, and nothing older than an hour", () => {
  expect(DB_CONTAINER).not.toBeNull();
  const out = psql(`${seed}
    ${claim("first", OWN, PC)}
    ${claim("second", OWN, PC)}`);
  expect(out).toContain("first:milk,dentist");
  expect(out).toContain("second:");
  expect(out).not.toMatch(/second:\S/);
  expect(out).not.toContain("yesterday");
});

test("a device of another family gets nothing by naming this one, and this one nothing of theirs", () => {
  const out = psql(`${seed}
    ${claim("cross", OTHER, PC)}
    ${claim("mixed", OWN, THEIRS)}
    ${claim("own", OTHER, THEIRS)}`);
  expect(out).toMatch(/cross:$/m);
  expect(out).toMatch(/mixed:$/m);
  expect(out).toContain("own:theirs");
});

test("a device whose switch is off gets nothing, also what was queued before", () => {
  const out = psql(`${seed}
    ${claim("off", OWN, LAPTOP)}
    UPDATE push_subscriptions SET is_active = false WHERE endpoint = 'tiedenwerk-desktop:${PC}';
    ${claim("switched-off", OWN, PC)}`);
  expect(out).toMatch(/off:$/m);
  expect(out).toMatch(/switched-off:$/m);
});

test("only the desktop row counts as the switch: a browser row of the same device does not", () => {
  const out = psql(`${seed}
    UPDATE push_subscriptions SET is_active = false WHERE endpoint = 'tiedenwerk-desktop:${PC}';
    INSERT INTO push_subscriptions (device_id, family_id, endpoint, p256dh_key, auth_key, is_active)
      VALUES ('${PC}', '${OWN}', 'https://push.example/claude-desktop', 'k', 'a', true);
    ${claim("web-only", OWN, PC)}`);
  expect(out).toMatch(/web-only:$/m);
});

test("a removed device takes what waits for it along", () => {
  const out = psql(`${seed}
    DELETE FROM devices WHERE id = '${PC}';
    SELECT 'left:' || count(*) FROM tiedenwerk.desktop_notifications WHERE device_id = '${PC}';`);
  expect(out).toContain("left:0");
});

test("two claims at once never hand out the same notification", () => {
  // Marked delivered in the statement that selects, and rows another claim
  // holds are skipped rather than waited for and handed out again.
  const fn = psql(`SELECT pg_get_functiondef('tiedenwerk.desktop_notifications_claim(uuid,uuid,interval,integer)'::regprocedure);`);
  expect(fn).toMatch(/UPDATE tiedenwerk\.desktop_notifications/i);
  expect(fn).toMatch(/SET delivered_at = now\(\)/i);
  expect(fn).toMatch(/delivered_at IS NULL/i);
  expect(fn).toMatch(/FOR UPDATE SKIP LOCKED/i);
});

test("the browser roles can neither read the outbox nor call the claim", () => {
  const out = psql(`
    SELECT r || ':' || has_table_privilege(r, 'tiedenwerk.desktop_notifications', 'SELECT')
                || ':' || has_function_privilege(r, 'tiedenwerk.desktop_notifications_claim(uuid,uuid,interval,integer)', 'EXECUTE')
      FROM unnest(ARRAY['anon','authenticated']) r ORDER BY 1;`);
  expect(out.split("\n")).toEqual(["anon:false:false", "authenticated:false:false"]);
});

test("a VAPID key change leaves desktop rows on and unmarked", () => {
  const out = psql(`${seed}
    INSERT INTO public.instance_settings (key, value) VALUES ('push_vapid_key', 'claude-old-key')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
    SELECT 'check:' || deactivated FROM tiedenwerk.push_key_check('claude-new-key');
    SELECT 'pc:' || is_active || ':' || coalesce(vapid_key_fingerprint, '-') || ':' || (vapid_key_retired_at IS NULL)
      FROM push_subscriptions WHERE endpoint = 'tiedenwerk-desktop:${PC}';`);
  expect(out).toContain("pc:true:-:true");
});
