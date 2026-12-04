import { test } from "@playwright/test";
import { SESSION_COOKIE } from "../../src/lib/session";

/**
 * A signed-in screen for specs that call a session-checked route in process
 * with no stack: the route's requireSession reads the session from the
 * database through PostgREST, and this answers that read.
 *
 * `withStubSession()` points the server's database client at a stub address
 * for the file's tests (POSTGREST_URL, and a service key when none is set)
 * and puts both back afterwards. The spec's own fetch stub hands every
 * request to `stubSessionAnswer` first: a request for the stub address gets
 * the session row (device_sessions), an empty answer for any other read (a
 * family with no stored keys, so the server's keys apply) and 204 for a
 * write (the session's last-used heartbeat). `stubSessionCookie` is the
 * Cookie header that signs a request in.
 */

export const STUB_DB = "http://session-stub.invalid";

/** Whether a request goes to the stub database: by its parsed origin, not by a prefix of the string. */
export function isStubDbUrl(url: string): boolean {
  try {
    return new URL(url).origin === STUB_DB;
  } catch {
    return false;
  }
}
export const STUB_FAMILY_ID = "c1a0de00-5e55-4000-8000-00000000f001";
export const stubSessionCookie = `${SESSION_COOKIE}=stub-session-token`;

const SESSION_ROW = {
  id: "c1a0de00-5e55-4000-8000-00000000a001",
  family_id: STUB_FAMILY_ID,
  device_id: "c1a0de00-5e55-4000-8000-00000000d001",
  expires_at: "2999-01-01T00:00:00Z",
  revoked_at: null,
  last_used_at: new Date().toISOString(),
  settings_unlocked_until: null,
};

const ENV = ["POSTGREST_URL", "TIEDENWERK_SERVICE_ROLE_KEY"] as const;

export function withStubSession(): void {
  const before: Record<string, string | undefined> = {};
  test.beforeAll(() => {
    for (const k of ENV) before[k] = process.env[k];
    process.env.POSTGREST_URL = STUB_DB;
    process.env.TIEDENWERK_SERVICE_ROLE_KEY ??= "stub-service-key";
  });
  test.afterAll(() => {
    for (const k of ENV) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
  });
}

/** The stub database's answer, or undefined for a request that is not for it. */
export function stubSessionAnswer(input: RequestInfo | URL, init?: RequestInit): Response | undefined {
  const url = String(input instanceof Request ? input.url : input);
  if (!isStubDbUrl(url)) return undefined;
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (method !== "GET" && method !== "HEAD") return new Response(null, { status: 204 });
  const rows = new URL(url).pathname.endsWith("/device_sessions") ? [SESSION_ROW] : [];
  return new Response(JSON.stringify(rows), { status: 200, headers: { "content-type": "application/json" } });
}
