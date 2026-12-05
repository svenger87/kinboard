import { test } from "@playwright/test";
import { SESSION_COOKIE } from "../../src/lib/session";

/**
 * A stand-in database for specs that call a session-checked route in process
 * without a stack.
 *
 * The server's database client talks to PostgREST over `fetch`. With
 * `installRouteDbStub()` it is pointed at a stub address for the file's tests,
 * and the spec's own fetch stub hands every request to `routeDbAnswer` first:
 * a read of `device_sessions` returns one live session for STUB_FAMILY, a
 * read of `settings` or `integration_secrets` returns the row the spec put in
 * `rows` for the requested key (filtered by family and key, as the real
 * query is), any other read is empty, and a write answers 204. Everything
 * that is not for the stub address comes back undefined, so the spec decides
 * what the upstream says.
 *
 * `stubCookie` is the Cookie header that signs a request in.
 */

export const STUB_DB_ORIGIN = "http://route-db-stub.invalid";
export const STUB_FAMILY = "c1a0de00-5e55-4000-8000-0000000fa001";
export const stubCookie = `${SESSION_COOKIE}=route-db-stub-token`;

/** The session every signed-in request gets; a spec may point it at another family for a test. */
export const SESSION_ROW = {
  id: "c1a0de00-5e55-4000-8000-0000000fa0a1",
  family_id: STUB_FAMILY,
  device_id: "c1a0de00-5e55-4000-8000-0000000fa0d1",
  expires_at: "2999-01-01T00:00:00Z",
  revoked_at: null,
  last_used_at: new Date().toISOString(),
  settings_unlocked_until: null,
};

/** Rows by table, each with `family_id`, `key` and `value`. */
export interface StubRows {
  settings: Array<{ family_id: string; key: string; value: unknown }>;
  integration_secrets: Array<{ family_id: string; key: string; value: unknown }>;
}

export const rows: StubRows = { settings: [], integration_secrets: [] };

const ENV = ["POSTGREST_URL", "TIEDENWERK_SERVICE_ROLE_KEY"] as const;

export function installRouteDbStub(): void {
  const before: Record<string, string | undefined> = {};
  test.beforeAll(() => {
    for (const k of ENV) before[k] = process.env[k];
    process.env.POSTGREST_URL = STUB_DB_ORIGIN;
    process.env.TIEDENWERK_SERVICE_ROLE_KEY ??= "route-db-stub-key";
  });
  test.afterAll(() => {
    for (const k of ENV) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
  });
  test.beforeEach(() => {
    rows.settings = [];
    rows.integration_secrets = [];
  });
}

function eqFilter(url: URL, column: string): string | undefined {
  const raw = url.searchParams.get(column);
  return raw?.startsWith("eq.") ? raw.slice(3) : undefined;
}

/** The stub database's answer, or undefined for a request that is not for it. */
export function routeDbAnswer(input: RequestInfo | URL, init?: RequestInit): Response | undefined {
  const href = String(input instanceof Request ? input.url : input);
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return undefined;
  }
  if (url.origin !== STUB_DB_ORIGIN) return undefined;
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (method !== "GET" && method !== "HEAD") return new Response(null, { status: 204 });

  const table = url.pathname.split("/").filter(Boolean).pop() ?? "";
  let found: unknown[] = [];
  if (table === "device_sessions") found = [SESSION_ROW];
  else if (table === "settings" || table === "integration_secrets") {
    const family = eqFilter(url, "family_id");
    const key = eqFilter(url, "key");
    found = rows[table]
      .filter((r) => (family === undefined || r.family_id === family) && (key === undefined || r.key === key))
      .map((r) => ({ value: r.value }));
  }
  return new Response(JSON.stringify(found), { status: 200, headers: { "content-type": "application/json" } });
}
