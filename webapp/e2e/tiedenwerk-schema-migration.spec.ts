import { test, expect } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The server-only schema is `tiedenwerk` now (migrate.sh's bootstrap and
 * migrations/100_tiedenwerk_schema.sql), and an install from before keeps
 * working both ways until 2.0:
 *
 * - updating: the record of applied migrations moves with its rows, so
 *   nothing is applied twice; the server identity moves with its key; the
 *   change feed's triggers are replaced one for one;
 * - rolling back: the runner of the release before (fixtures/
 *   migrate-before-rename.sh, a copy of it) on the renamed database finds
 *   its record under the old name, applies nothing it already had, and
 *   records what it does apply where the new runner sees it; an older
 *   webapp still hears changes on the old channel and still gets its push
 *   key check and its identity under the old names.
 *
 * Runs the repository's own migration files with both runners against a
 * throwaway postgres:15-alpine container (no ports, removed afterwards), one
 * database per test. Skipped where there is no Docker.
 */

const DOCKER_DIR = join(__dirname, "..", "docker");
const MIGRATIONS = join(DOCKER_DIR, "migrations");
const NEW_RUNNER = join(DOCKER_DIR, "migrate.sh");
const OLD_RUNNER = join(__dirname, "fixtures", "migrate-before-rename.sh");
const NAME = `kb-schema-rename-spec-${process.pid}`;

const hasDocker = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

/** The files the release before the rename had that matter here. */
const BEFORE = [
  "065_instance_settings.sql",
  "084_change_feed.sql",
  "095_push_key_fingerprint.sql",
  "097_desktop_device_changes.sql",
  "098_server_identity.sql",
  "099_device_display_policy.sql",
];
const AFTER = [...BEFORE, "100_tiedenwerk_schema.sql"];

/** Just enough of the base schema for those files and their triggers. */
const BASE = `
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $$;
CREATE TABLE public.devices (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  family_id UUID NOT NULL,
  name TEXT,
  is_kiosk BOOLEAN DEFAULT false,
  layout_id UUID,
  has_presence_sensor BOOLEAN DEFAULT false,
  last_seen TIMESTAMPTZ
);
CREATE TABLE public.notes (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  family_id UUID NOT NULL,
  title TEXT
);
CREATE TABLE public.push_subscriptions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  device_id UUID NOT NULL,
  family_id UUID NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh_key TEXT NOT NULL,
  auth_key TEXT NOT NULL,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
`;

const FAMILY = "00000000-0000-0000-0000-0000000000f1";

function psql(db: string, sql: string): string {
  return execFileSync("docker", ["exec", "-i", NAME, "psql", "-U", "postgres", "-d", db, "-v", "ON_ERROR_STOP=1", "-qtA", "-F", "|"], {
    input: sql,
    encoding: "utf8",
  }).trim();
}

let n = 0;
function database(): string {
  const db = `t${++n}`;
  psql("postgres", `CREATE DATABASE ${db};`);
  psql(db, BASE);
  return db;
}

const dirs: string[] = [];
/** A migrations folder holding `files` (plus any extra ones written in). */
function folder(files: string[], extra: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "schema-rename-"));
  dirs.push(dir);
  for (const f of files) copyFileSync(join(MIGRATIONS, f), join(dir, f));
  for (const [f, sql] of Object.entries(extra)) writeFileSync(join(dir, f), sql);
  return dir;
}

/** One run of a runner; its last log line ("done: N applied, M already up to date"). */
function migrate(runner: string, db: string, dir: string): string {
  const r = spawnSync("sh", [runner], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, MIGRATIONS_DIR: dir, PSQL: `docker exec -i ${NAME} psql -U postgres -d ${db}` } as unknown as NodeJS.ProcessEnv,
  });
  expect(r.status, `${runner}: ${r.stdout}\n${r.stderr}`).toBe(0);
  return r.stdout.trim().split("\n").pop() ?? "";
}

const relkind = (db: string, name: string) => psql(db, `SELECT coalesce((SELECT relkind::text FROM pg_class WHERE oid = to_regclass('${name}')), '-');`);

/** An install of the release before the rename, with an identity and a device. */
function installBefore(): string {
  const db = database();
  expect(migrate(OLD_RUNNER, db, folder(BEFORE))).toBe(`[migrate] done: ${BEFORE.length} applied, 0 already up to date`);
  psql(db, `INSERT INTO kinboard.server_identity (id, public_key, private_key) VALUES (1, 'the-public-key', 'the-private-key');`);
  psql(db, `INSERT INTO public.devices (family_id, name) VALUES ('${FAMILY}', 'Kitchen');`);
  expect(relkind(db, "kinboard.schema_migrations")).toBe("r");
  return db;
}

test.describe("the kinboard schema becomes tiedenwerk", () => {
  test.skip(!hasDocker, "no Docker here");
  test.describe.configure({ mode: "serial" });

  test.beforeAll(() => {
    spawnSync("docker", ["rm", "-f", NAME], { stdio: "ignore" });
    execFileSync("docker", ["run", "-d", "--rm", "--name", NAME, "-e", "POSTGRES_PASSWORD=spec", "postgres:15-alpine"], { stdio: "ignore" });
    for (let i = 0; i < 60; i++) {
      if (spawnSync("docker", ["exec", NAME, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"], { stdio: "ignore" }).status === 0
        && spawnSync("docker", ["exec", NAME, "psql", "-h", "127.0.0.1", "-U", "postgres", "-c", "SELECT 1"], { stdio: "ignore" }).status === 0) return;
      execFileSync("sleep", ["0.5"]);
    }
    throw new Error("postgres did not come up");
  });

  test.afterAll(() => {
    spawnSync("docker", ["rm", "-f", NAME], { stdio: "ignore" });
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  test("updating: the record moves with its rows, so only the new file is applied, once", () => {
    const db = installBefore();
    expect(migrate(NEW_RUNNER, db, folder(AFTER))).toBe(`[migrate] done: 1 applied, ${BEFORE.length} already up to date`);
    expect(relkind(db, "tiedenwerk.schema_migrations")).toBe("r");
    expect(relkind(db, "kinboard.schema_migrations")).toBe("v");
    expect(psql(db, "SELECT count(*) FROM tiedenwerk.schema_migrations;")).toBe(String(AFTER.length));
    expect(psql(db, "SELECT count(*) FROM kinboard.schema_migrations;")).toBe(String(AFTER.length));
    expect(migrate(NEW_RUNNER, db, folder(AFTER))).toBe(`[migrate] done: 0 applied, ${AFTER.length} already up to date`);
  });

  test("updating: the server keeps its identity, under both names", () => {
    const db = installBefore();
    migrate(NEW_RUNNER, db, folder(AFTER));
    expect(relkind(db, "tiedenwerk.server_identity")).toBe("r");
    expect(relkind(db, "kinboard.server_identity")).toBe("v");
    expect(psql(db, "SELECT public_key || ',' || private_key FROM tiedenwerk.server_identity WHERE id = 1;")).toBe("the-public-key,the-private-key");
    expect(psql(db, "SELECT public_key FROM kinboard.server_identity WHERE id = 1;")).toBe("the-public-key");
    // Neither the browser roles nor anyone else may read it, under either name.
    expect(psql(db, `SELECT has_table_privilege('anon', 'tiedenwerk.server_identity', 'SELECT'),
                            has_table_privilege('authenticated', 'kinboard.server_identity', 'SELECT');`)).toBe("f|f");
  });

  test("updating: every change-feed trigger is replaced one for one, and a change is announced on both channels", () => {
    const db = installBefore();
    migrate(NEW_RUNNER, db, folder(AFTER));
    const triggers = psql(db, `SELECT c.relname || ':' || t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                                WHERE t.tgname LIKE '%change_feed' ORDER BY 1;`).split("\n");
    expect(triggers).toEqual(["devices:tiedenwerk_change_feed", "notes:tiedenwerk_change_feed", "push_subscriptions:tiedenwerk_change_feed"]);
    // devices announces only the columns 099 chose; the heartbeat stays quiet.
    expect(psql(db, `SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgname = 'tiedenwerk_change_feed' AND tgrelid = 'public.devices'::regclass;`))
      .toBe("CREATE TRIGGER tiedenwerk_change_feed AFTER INSERT OR DELETE OR UPDATE OF is_kiosk, layout_id, has_presence_sensor, display_policy ON public.devices FOR EACH ROW EXECUTE FUNCTION tiedenwerk_notify_change()");

    const heard = execFileSync("docker", ["exec", "-i", NAME, "psql", "-U", "postgres", "-d", db, "-v", "ON_ERROR_STOP=1"], {
      input: `LISTEN tiedenwerk_changes; LISTEN kinboard_changes;
              INSERT INTO public.notes (family_id, title) VALUES ('${FAMILY}', 'milk');
              UPDATE public.devices SET last_seen = now();
              SELECT 1;`,
      encoding: "utf8",
    });
    const notices = heard.split("\n").filter((l) => l.startsWith("Asynchronous notification"));
    // One INSERT, announced once per channel; the heartbeat not at all.
    expect(notices.filter((l) => l.includes('"tiedenwerk_changes"'))).toHaveLength(1);
    expect(notices.filter((l) => l.includes('"kinboard_changes"'))).toHaveLength(1);
    expect(notices[0]).toContain('"table": "notes"');
  });

  test("the push key check answers under both names", () => {
    const db = installBefore();
    migrate(NEW_RUNNER, db, folder(AFTER));
    const fp = `sha256:${"a".repeat(64)}`;
    expect(psql(db, `SELECT coalesce(previous, '-'), backfilled, deactivated, removed FROM tiedenwerk.push_key_check('${fp}');`)).toBe("-|0|0|0");
    expect(psql(db, `SELECT coalesce(previous, '-'), backfilled, deactivated, removed FROM kinboard.push_key_check('${fp}');`)).toBe(`${fp}|0|0|0`);
  });

  test("the Integration API's actor header is read under the new name and the old one", () => {
    const db = installBefore();
    migrate(NEW_RUNNER, db, folder(AFTER));
    const source = (headers: string) =>
      psql(db, `SELECT set_config('request.headers', '${headers}', false); SELECT source FROM public.todo_actor('${FAMILY}');`).split("\n").pop();
    expect(source('{"x-tiedenwerk-actor":"integration"}')).toBe("integration");
    expect(source('{"x-kinboard-actor":"integration"}')).toBe("integration");
    expect(source("{}")).toBe("server");
  });

  test("rolling back: the runner from before finds its record, applies nothing twice, and records where the new one reads", () => {
    const db = installBefore();
    migrate(NEW_RUNNER, db, folder(AFTER));
    // The older image on the renamed database: the same files it had.
    expect(migrate(OLD_RUNNER, db, folder(BEFORE))).toBe(`[migrate] done: 0 applied, ${BEFORE.length} already up to date`);
    // A file only it has is applied and recorded, through the view.
    const probe = { "101_rollback_probe.sql": "CREATE TABLE IF NOT EXISTS public.rollback_probe (id int);\n" };
    expect(migrate(OLD_RUNNER, db, folder(BEFORE, probe))).toBe(`[migrate] done: 1 applied, ${BEFORE.length} already up to date`);
    expect(psql(db, "SELECT count(*) FROM tiedenwerk.schema_migrations WHERE name = '101_rollback_probe.sql';")).toBe("1");
    expect(relkind(db, "kinboard.schema_migrations")).toBe("v");
    // And updating again is a no-op.
    expect(migrate(NEW_RUNNER, db, folder(AFTER, probe))).toBe(`[migrate] done: 0 applied, ${AFTER.length + 1} already up to date`);
  });

  test("a new install has the tiedenwerk tables, and the old names only as views and a wrapper", () => {
    const db = database();
    expect(migrate(NEW_RUNNER, db, folder(AFTER))).toBe(`[migrate] done: ${AFTER.length} applied, 0 already up to date`);
    expect(psql(db, `SELECT string_agg(c.relname || ':' || c.relkind::text, ',' ORDER BY c.relname) FROM pg_class c
                      JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'kinboard';`)).toBe("schema_migrations:v,server_identity:v");
    expect(psql(db, `SELECT count(*) FROM pg_trigger WHERE tgname = 'kinboard_change_feed';`)).toBe("0");
    expect(migrate(NEW_RUNNER, db, folder(AFTER))).toBe(`[migrate] done: 0 applied, ${AFTER.length} already up to date`);
  });

  test("two runners at once both succeed, and the record moves once", () => {
    const db = installBefore();
    const dir = folder(AFTER);
    const env = { PATH: process.env.PATH, MIGRATIONS_DIR: dir, PSQL: `docker exec -i ${NAME} psql -U postgres -d ${db}` } as unknown as NodeJS.ProcessEnv;
    // Both bootstraps race; the lock lets one move the table and the other find it moved.
    const out = execFileSync("sh", ["-c", `sh "${NEW_RUNNER}" --pending >/dev/null & a=$!; sh "${NEW_RUNNER}" --pending >/dev/null & b=$!; wait $a && wait $b`], { env, encoding: "utf8" });
    expect(out).toBe("");
    expect(relkind(db, "tiedenwerk.schema_migrations")).toBe("r");
    expect(relkind(db, "kinboard.schema_migrations")).toBe("v");
    expect(psql(db, "SELECT count(*) FROM tiedenwerk.schema_migrations;")).toBe(String(BEFORE.length));
  });
});
