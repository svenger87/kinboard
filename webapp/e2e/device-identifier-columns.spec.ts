import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { codeOnly } from "./source-helpers";
import { dbContainer } from "./whole-database";
import { DEVICE_CLIENT_COLUMNS, DEVICE_SELECT, DEVICE_SERVER_ONLY_COLUMNS, toClientDevice } from "../src/lib/device-columns";

/**
 * A device's identifiers are the server's alone
 * (migrations/106_device_identifier_columns.sql, src/lib/device-columns.ts).
 *
 * `hardware_id` (and the fingerprints derived from the browser) are what
 * /api/session/resume checks before it hands out a session, so no browser
 * role may read or write them, no route answers with them, and every
 * browser query of `devices` names its columns. The same for a push
 * subscription's endpoint and keys, and for the family's OAuth tokens.
 *
 * Two halves. The source checks need nothing running: the column list in
 * code against the migration's grant, every `.from("devices")` in src, every
 * browser read of push_subscriptions. The live checks need a stack
 * (FAMILY_CODE says there is one): a family of its own with two devices, the
 * first signed in through the real resume route, and what its token reaches
 * through /rest/v1.
 */

const ROOT = join(__dirname, "..");
const SRC = join(ROOT, "src");
const MIGRATION = readFileSync(join(ROOT, "docker", "migrations", "106_device_identifier_columns.sql"), "utf8");
const SQL = codeOnly(MIGRATION, { sql: true });

function columnsGranted(privilege: string, table: string, role: string): string[] {
  // GRANT <priv> (cols)[, <priv> (cols)] ON TABLE public.<table> TO <role>;
  for (const stmt of SQL.matchAll(/\bGRANT\s+([\s\S]*?)\s+ON\s+TABLE\s+public\.(\w+)\s+TO\s+(\w+)\s*;/gi)) {
    if (stmt[2] !== table || stmt[3] !== role) continue;
    const m = new RegExp(`\\b${privilege}\\s*\\(([^)]*)\\)`, "i").exec(stmt[1]);
    if (m) return m[1].split(",").map((c) => c.trim());
  }
  throw new Error(`no GRANT ${privilege} (...) ON TABLE public.${table} TO ${role} in 106`);
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** Each `.from("<table>")` with the select of its chain: the call's argument, "" for `.select()`, null for none. */
function selectsOf(table: string): { file: string; select: string | null }[] {
  const found: { file: string; select: string | null }[] = [];
  for (const file of sourceFiles(SRC)) {
    if (file.includes("/types/")) continue;
    const src = readFileSync(file, "utf8");
    const re = new RegExp(`\\.from\\(\\s*["'\`]${table}["'\`]\\s*\\)`, "g");
    for (const m of src.matchAll(re)) {
      // The chain runs to the end of the statement.
      const rest = src.slice(m.index! + m[0].length);
      const chain = rest.slice(0, rest.search(/;\s*(\n|$)/) + 1 || undefined);
      const sel = /\.select\(\s*([^)]*?)\s*\)/.exec(chain);
      found.push({ file: relative(ROOT, file), select: sel ? sel[1] : null });
    }
  }
  return found;
}

test.describe("source", () => {
  test("the browser's device columns are exactly what 106 grants, and every column is in one list or the other", () => {
    expect(columnsGranted("SELECT", "devices", "authenticated")).toEqual([...DEVICE_CLIENT_COLUMNS]);
    expect(DEVICE_SELECT).toBe(DEVICE_CLIENT_COLUMNS.join(","));
    for (const col of DEVICE_SERVER_ONLY_COLUMNS) {
      expect(DEVICE_CLIENT_COLUMNS as readonly string[]).not.toContain(col);
      // Not written by the browser either.
      expect(columnsGranted("INSERT", "devices", "authenticated")).not.toContain(col);
    }
    // Nothing for anon.
    expect(SQL).not.toMatch(/GRANT[^;]*\bTO\s+anon\b/i);
  });

  test("the browser reads no push endpoint or key", () => {
    const cols = columnsGranted("SELECT", "push_subscriptions", "authenticated");
    for (const secret of ["endpoint", "p256dh_key", "auth_key"]) expect(cols).not.toContain(secret);
    expect(SQL).not.toMatch(/GRANT[^;]*ON\s+TABLE\s+public\.oauth_credentials/i);
  });

  test("toClientDevice keeps the browser's columns and drops the identifiers", () => {
    const row: Record<string, unknown> = Object.fromEntries(
      [...DEVICE_CLIENT_COLUMNS, ...DEVICE_SERVER_ONLY_COLUMNS, "families"].map((c) => [c, `v-${c}`]),
    );
    expect(Object.keys(toClientDevice(row)).sort()).toEqual([...DEVICE_CLIENT_COLUMNS].sort());
  });

  // The session routes read the identifiers to check them, with the service
  // role, and answer through toClientDevice. Nothing else selects them, and
  // nothing selects `*`: in the browser PostgREST refuses it now, and on the
  // server it would hand the identifiers to whatever the route returns.
  const IDENTIFIER_READERS = new Set([
    "src/app/api/session/resume/route.ts",
    "src/app/api/session/join/route.ts",
    "src/app/api/session/create/route.ts",
  ]);

  test("every devices query names its columns, and none names an identifier, but the session routes'", () => {
    const all = selectsOf("devices");
    expect(all.length, "found no devices query: did the scan break?").toBeGreaterThan(15);
    const bad: string[] = [];
    for (const { file, select } of all) {
      if (IDENTIFIER_READERS.has(file) || select === null) continue;
      if (select === "" || /\*|hardware_id|fingerprint/.test(select)) bad.push(`${file}: .select(${select})`);
    }
    expect(bad).toEqual([]);
    for (const file of IDENTIFIER_READERS) {
      const src = readFileSync(join(ROOT, file), "utf8");
      expect(src, `${file} answers with a device row`).toMatch(/device:\s*toClientDevice\(/);
    }
  });

  test("no browser code reads a push endpoint or key, or the OAuth tokens", () => {
    const browser = (f: string) => !f.startsWith("src/app/api/") && !readFileSync(join(ROOT, f), "utf8").includes("createAdminClient");
    const bad = selectsOf("push_subscriptions")
      .filter(({ file }) => browser(file))
      .filter(({ select }) => select === "" || /\*|endpoint|p256dh|auth_key/.test(select ?? ""));
    expect(bad).toEqual([]);
    expect(selectsOf("oauth_credentials").filter(({ file }) => browser(file))).toEqual([]);
  });
});

test.describe("against a running stack", () => {
  test.skip(!process.env.FAMILY_CODE, "needs FAMILY_CODE: a running stack");
  test.describe.configure({ mode: "serial" });

  const BASE = (process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  const FAMILY = "c1a0de00-0106-4000-8000-00000000f001";
  const A = { id: "c1a0de00-0106-4000-8000-00000000a001", hw: `claude-devids-a-${randomBytes(8).toString("hex")}` };
  const B = { id: "c1a0de00-0106-4000-8000-00000000b001", hw: `claude-devids-b-${randomBytes(8).toString("hex")}` };
  let token = "";

  function psql(sql: string): string {
    return execFileSync(
      "docker",
      ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-v", "ON_ERROR_STOP=1"],
      { input: sql, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    ).trim();
  }

  function purge() {
    psql(`SELECT set_config('kinboard.hard_delete', 'on', false);
      DELETE FROM push_subscriptions WHERE family_id = '${FAMILY}';
      DELETE FROM devices WHERE family_id = '${FAMILY}';
      DELETE FROM families WHERE id = '${FAMILY}';`);
  }

  type Reply = { status: number; body: unknown };
  async function call(path: string, init: { method?: string; auth?: boolean; body?: unknown; prefer?: string } = {}): Promise<Reply> {
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (init.auth !== false && token) headers.Authorization = `Bearer ${token}`;
      if (init.body !== undefined) headers["Content-Type"] = "application/json";
      if (init.prefer) headers.Prefer = init.prefer;
      const res = await fetch(`${BASE}${path}`, {
        method: init.method ?? "GET",
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
      // The session routes are rate limited per address; other specs share it.
      if (res.status === 429 && attempt === 0) {
        await new Promise((r) => setTimeout(r, 61_000));
        continue;
      }
      const text = await res.text();
      let body: unknown = text;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        // kept as text
      }
      return { status: res.status, body };
    }
  }
  const code = (r: Reply) => (r.body as { code?: string } | null)?.code;
  const resume = (device_id: string, hardware_id: string) =>
    call("/api/session/resume", { method: "POST", auth: false, body: { device_id, hardware_id } });

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    purge();
    psql(`INSERT INTO families (id, name, join_code, setup_completed) VALUES ('${FAMILY}', 'claude-devids', 'CLAUDEDEVID1', true);
      INSERT INTO devices (id, family_id, name, hardware_id, fingerprint, fingerprint_history) VALUES
        ('${A.id}', '${FAMILY}', 'claude-devids-a', '${A.hw}', 'claude-fp-a', ARRAY['claude-fp-a']),
        ('${B.id}', '${FAMILY}', 'claude-devids-b', '${B.hw}', 'claude-fp-b', ARRAY['claude-fp-b']);
      INSERT INTO push_subscriptions (device_id, family_id, endpoint, p256dh_key, auth_key, is_active) VALUES
        ('${B.id}', '${FAMILY}', 'https://push.example/claude-devids-b', 'claude-p256dh', 'claude-auth', true);`);
    // A signs in the way a returning screen does, with its own pair.
    const res = await resume(A.id, A.hw);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as { token: string; device: Record<string, unknown> };
    token = body.token;
    expect(token).toBeTruthy();
    // And the answer carries none of its identifiers.
    expect(Object.keys(body.device).sort()).toEqual([...DEVICE_CLIENT_COLUMNS].sort());
  });

  test.afterAll(() => {
    purge();
    expect(psql(`SELECT count(*) FROM devices WHERE family_id = '${FAMILY}'`)).toBe("0");
  });

  test("the database: every column of devices is in one list or the other, and the browser reads exactly the client list", () => {
    const cols = psql(`SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'devices' ORDER BY column_name`).split("\n");
    expect(cols, "a column of devices is in neither list of src/lib/device-columns.ts: decide whether the browser may read it")
      .toEqual([...DEVICE_CLIENT_COLUMNS, ...DEVICE_SERVER_ONLY_COLUMNS].sort());
    const readable = psql(`SELECT string_agg(column_name, ',' ORDER BY column_name) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'devices'
        AND has_column_privilege('authenticated', 'public.devices', column_name, 'SELECT')`);
    expect(readable.split(",")).toEqual([...DEVICE_CLIENT_COLUMNS].sort());
  });

  test("a family token lists the family's devices with the browser's columns, and no identifier", async () => {
    const res = await call(`/rest/v1/devices?select=${DEVICE_SELECT}&family_id=eq.${FAMILY}&order=created_at`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const rows = res.body as Record<string, unknown>[];
    expect(rows.map((r) => r.id).sort()).toEqual([A.id, B.id].sort());
    for (const r of rows) for (const col of DEVICE_SERVER_ONLY_COLUMNS) expect(r).not.toHaveProperty(col);
  });

  test("a family token is refused every identifier, alone, together and through *", async () => {
    for (const select of ["*", "id,hardware_id", "hardware_id", "fingerprint", "fingerprint_history", `${DEVICE_SELECT},hardware_id`]) {
      const res = await call(`/rest/v1/devices?select=${select}&id=eq.${B.id}`);
      expect(res.status, `select=${select}: ${JSON.stringify(res.body)}`).toBeGreaterThanOrEqual(400);
      expect(code(res), `select=${select}`).toBe("42501");
    }
    // A filter on it is a read of it too.
    const probe = await call(`/rest/v1/devices?select=id&hardware_id=eq.${B.hw}`);
    expect(code(probe), JSON.stringify(probe.body)).toBe("42501");
  });

  test("a family token cannot write an identifier, so it cannot set one it knows", async () => {
    const res = await call(`/rest/v1/devices?id=eq.${B.id}`, { method: "PATCH", body: { hardware_id: "claude-devids-chosen" }, prefer: "return=minimal" });
    expect(code(res), JSON.stringify(res.body)).toBe("42501");
    expect(psql(`SELECT hardware_id FROM devices WHERE id = '${B.id}'`)).toBe(B.hw);
    const ins = await call("/rest/v1/devices", {
      method: "POST", body: { family_id: FAMILY, name: "claude-devids-new", hardware_id: "claude-devids-chosen" }, prefer: "return=minimal",
    });
    expect(code(ins), JSON.stringify(ins.body)).toBe("42501");
  });

  test("the app's own device queries work: the list, the heartbeat's read-back, a rename, the layout query", async () => {
    const beat = await call(`/rest/v1/devices?id=eq.${A.id}&select=${DEVICE_SELECT}`, {
      method: "PATCH", body: { last_seen: new Date().toISOString() }, prefer: "return=representation",
    });
    expect(beat.status, JSON.stringify(beat.body)).toBe(200);
    expect((beat.body as { id: string }[])[0].id).toBe(A.id);
    const rename = await call(`/rest/v1/devices?id=eq.${A.id}&select=${DEVICE_SELECT}`, {
      method: "PATCH", body: { name: "claude-devids-a", has_presence_sensor: false }, prefer: "return=representation",
    });
    expect(rename.status, JSON.stringify(rename.body)).toBe(200);
    // src/hooks/use-layouts.ts
    const layouts = await call(`/rest/v1/devices?select=id,is_kiosk,layout_id,has_presence_sensor,display_policy&id=eq.${A.id}`);
    expect(layouts.status, JSON.stringify(layouts.body)).toBe(200);
  });

  test("push: the device's switch reads, the endpoint and keys do not, writes are the server's; OAuth tokens are not readable", async () => {
    // src/hooks/use-device-notifications.ts
    const on = await call(`/rest/v1/push_subscriptions?select=id&device_id=eq.${B.id}&is_active=eq.true&limit=1`);
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect((on.body as unknown[]).length).toBe(1);
    for (const select of ["*", "endpoint", "p256dh_key", "auth_key"]) {
      const res = await call(`/rest/v1/push_subscriptions?select=${select}&device_id=eq.${B.id}`);
      expect(code(res), `select=${select}: ${JSON.stringify(res.body)}`).toBe("42501");
    }
    const redirect = await call(`/rest/v1/push_subscriptions?device_id=eq.${B.id}`, {
      method: "PATCH", body: { endpoint: "https://push.example/claude-devids-elsewhere" }, prefer: "return=minimal",
    });
    expect(code(redirect), JSON.stringify(redirect.body)).toBe("42501");
    expect(psql(`SELECT endpoint FROM push_subscriptions WHERE device_id = '${B.id}'`)).toBe("https://push.example/claude-devids-b");
    const oauth = await call(`/rest/v1/oauth_credentials?select=id`);
    expect(code(oauth), JSON.stringify(oauth.body)).toBe("42501");
  });

  test("resume: another device's session is out of reach, and its own pair still works", async () => {
    // Everything A's token can learn about B, put to the route that issues
    // sessions: B's id, and whatever it gets back for B's hardware_id.
    const learn = await call(`/rest/v1/devices?select=id,hardware_id&id=eq.${B.id}`);
    const learned = learn.status === 200 ? (learn.body as { hardware_id?: string }[])[0]?.hardware_id : undefined;
    expect(learned, "a family token read another device's hardware_id").toBeUndefined();
    const wrong = await resume(B.id, learned ?? `claude-devids-guess-${randomUUID()}`);
    // Refused, with nothing of a session in the answer.
    expect(wrong.status, JSON.stringify(wrong.body)).toBe(401);
    expect(wrong.body).toEqual({ error: "not recognised" });
    expect(JSON.stringify(wrong.body)).not.toContain(B.hw);
    // And the very answer an id that exists nowhere gets: a wrong hardware id
    // does not tell a caller that B's id is real.
    const nobody = await resume(randomUUID(), `claude-devids-guess-${randomUUID()}`);
    expect(nobody.status, JSON.stringify(nobody.body)).toBe(wrong.status);
    expect(nobody.body).toEqual(wrong.body);
    // The control: B's own pair signs B in, so the 401 above is the check, not a broken route.
    const right = await resume(B.id, B.hw);
    expect(right.status, JSON.stringify(right.body)).toBe(200);
    expect(JSON.stringify(right.body)).not.toContain(B.hw);
    expect(JSON.stringify(right.body)).not.toContain("claude-fp-b");
  });
});
