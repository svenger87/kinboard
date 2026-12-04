import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { hasServiceKey } from "./helpers/service-key";
import { allowNewFamilies, lanPeer } from "./helpers/test-peer";
import { createAdminClient } from "../src/lib/db/server";
import { SESSION_COOKIE } from "../src/lib/session";
import { POST as createFamily } from "../src/app/api/session/create/route";
import { GET as tokenGet } from "../src/app/api/session/token/route";

/**
 * What a screen is told about its session, against a real database, in
 * process with real session cookies.
 *
 * A wall screen was signed out by a database hiccup: the token route's
 * session check answered "no session" for an error as for a missing row, the
 * browser then queried without a token, the family lookup came back empty
 * under row-level security, and the guard took that for a deleted family and
 * sent the screen to the join page. Here the check is made to fail once and
 * the route must say so (503), not "no session".
 *
 * The same route now tells a removed device ("revoked": its cookie no longer
 * resolves) from one that never had a session ("none"), which is what lets
 * the screen say it was removed instead of a generic error.
 *
 * And creating a family must not leave one behind when a later step fails:
 * an orphan nobody holds the join code of closes the new-family gate.
 *
 * Needs a service-role key and POSTGREST_URL; skipped without. Families are
 * `claude-live-session-*` and removed afterwards.
 */

const HAS_STACK = hasServiceKey() && !!(process.env.POSTGREST_URL || process.env.SUPABASE_URL);
test.skip(!HAS_STACK, "needs a service-role key and POSTGREST_URL for a running stack");
test.describe.configure({ mode: "serial" });

const STAMP = `${Date.now()}`;
const PREFIX = "claude-live-session-";
let db: any;

function req(path: string, init: { method?: string; body?: unknown; cookie?: string } = {}): NextRequest {
  return new NextRequest(`http://localhost:3000${path}`, {
    method: init.method ?? "GET",
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    headers: {
      "content-type": "application/json",
      ...lanPeer("10.98"),
      ...(init.cookie ? { cookie: `${SESSION_COOKIE}=${init.cookie}` } : {}),
    },
  });
}

/**
 * Make the next request the server sends that `match` picks answer `answer`
 * instead of reaching PostgREST. Returns how many it intercepted.
 */
function intercept(match: (url: string, method: string) => boolean, answer: () => Response, times = 1) {
  const real = globalThis.fetch;
  const state = { hits: 0 };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (state.hits < times && match(url, method)) {
      state.hits++;
      return answer();
    }
    return real(input, init);
  }) as typeof fetch;
  return { state, restore: () => (globalThis.fetch = real) };
}

/**
 * A failure postgrest-js passes on: a statement that timed out on a busy
 * database. (A 503 or a dropped connection on a read is retried by the
 * client itself up to three times, so only a longer outage reaches the
 * route that way; the outcome is the same.)
 */
const unavailable = () =>
  new Response(JSON.stringify({ code: "57014", message: "canceling statement due to statement timeout" }), {
    status: 500,
    headers: { "content-type": "application/json" },
  });

async function make(name: string): Promise<{ id: string; cookie: string; deviceId: string }> {
  const res = await createFamily(
    req("/api/session/create", { method: "POST", body: { familyName: name, deviceName: name, hardwareId: name } }),
  );
  const json = await res.json();
  expect(res.status, JSON.stringify(json)).toBe(200);
  return { id: json.family.id, cookie: res.cookies.get(SESSION_COOKIE)!.value, deviceId: json.device.id };
}

async function familiesNamed(name: string): Promise<number> {
  const { data, error } = await db.from("families").select("id").eq("name", name);
  if (error) throw error;
  return data.length;
}

test.beforeAll(() => {
  db = createAdminClient();
});

test.afterAll(async () => {
  if (!db) return;
  const { data } = await db.from("families").select("id").like("name", `${PREFIX}%`);
  for (const f of data ?? []) await db.rpc("delete_family", { p_family_id: f.id });
  await db.from("devices").delete().like("hardware_id", `${PREFIX}%`);
});

test.describe("the token route", () => {
  allowNewFamilies();

  test("a failed session check is a 503, and the next one answers normally", async () => {
    const fam = await make(`${PREFIX}blip-${STAMP}`);
    const fault = intercept((url) => url.includes("/device_sessions"), unavailable);
    let res: Response;
    try {
      res = await tokenGet(req("/api/session/token", { cookie: fam.cookie }));
    } finally {
      fault.restore();
    }
    // The fault really fired: a green test must not be one that never reached it.
    expect(fault.state.hits).toBe(1);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.token ?? null).toBeNull();
    expect(res.headers.get("cache-control")).toContain("no-store");

    const after = await tokenGet(req("/api/session/token", { cookie: fam.cookie }));
    expect(after.status).toBe(200);
    const ok = await after.json();
    expect(typeof ok.token).toBe("string");
    expect(ok.familyId).toBe(fam.id);
    expect(ok.session).toBe("ok");
  });

  test("no cookie is 'none'; a removed device's cookie is 'revoked'", async () => {
    const none = await tokenGet(req("/api/session/token"));
    expect(none.status).toBe(200);
    expect(await none.json()).toMatchObject({ token: null, session: "none" });

    const fam = await make(`${PREFIX}removed-${STAMP}`);
    // What Settings → Devices → Remove does: the device row goes, its sessions with it.
    const { error } = await db.from("devices").delete().eq("id", fam.deviceId);
    expect(error).toBeNull();
    const removed = await tokenGet(req("/api/session/token", { cookie: fam.cookie }));
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ token: null, familyId: null, session: "revoked" });

    // A cookie that never belonged to anything reads the same: it is not a session.
    const bogus = await tokenGet(req("/api/session/token", { cookie: "not-a-session" }));
    expect(await bogus.json()).toMatchObject({ token: null, session: "revoked" });
  });
});

test.describe("creating a family", () => {
  allowNewFamilies();

  for (const [step, path] of [
    ["the device row", "/devices"],
    ["the session", "/device_sessions"],
  ] as const) {
    test(`a failure writing ${step} leaves no family behind`, async () => {
      const name = `${PREFIX}orphan-${step.replace(/\W+/g, "-")}-${STAMP}`;
      const fault = intercept((url, method) => method === "POST" && new URL(url).pathname.endsWith(path), unavailable);
      let res: Awaited<ReturnType<typeof createFamily>>;
      try {
        res = await createFamily(
          req("/api/session/create", { method: "POST", body: { familyName: name, deviceName: name, hardwareId: name } }),
        );
      } finally {
        fault.restore();
      }
      expect(fault.state.hits).toBe(1);
      expect(res.status).toBe(500);
      expect(res.cookies.get(SESSION_COOKIE)?.value ?? null).toBeNull();
      expect(await familiesNamed(name)).toBe(0);
    });
  }
});

test.describe("creating a family while another is being created", () => {
  // The gate as a household's server has it: closed once a family exists.
  let before: string | undefined;
  test.beforeAll(() => {
    before = process.env.TIEDENWERK_ALLOW_NEW_FAMILIES;
    delete process.env.TIEDENWERK_ALLOW_NEW_FAMILIES;
  });
  test.afterAll(() => {
    if (before !== undefined) process.env.TIEDENWERK_ALLOW_NEW_FAMILIES = before;
  });

  test("a family that loses the race to be the first is removed again and refused", async () => {
    // Two first screens at once both count zero families before either
    // inserts. Here the count is made to say zero while families exist:
    // this request is then the one that is not first.
    const name = `${PREFIX}race-${STAMP}`;
    const fault = intercept(
      (url, method) => method === "HEAD" && new URL(url).pathname.endsWith("/families"),
      () => new Response(null, { status: 200, headers: { "content-range": "*/0" } }),
    );
    let res: Awaited<ReturnType<typeof createFamily>>;
    try {
      res = await createFamily(
        req("/api/session/create", { method: "POST", body: { familyName: name, deviceName: name, hardwareId: name } }),
      );
    } finally {
      fault.restore();
    }
    expect(fault.state.hits).toBe(1);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("new_families_disabled");
    expect(res.cookies.get(SESSION_COOKIE)?.value ?? null).toBeNull();
    expect(await familiesNamed(name)).toBe(0);
  });
});
