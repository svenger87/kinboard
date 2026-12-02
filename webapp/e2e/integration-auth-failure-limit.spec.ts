import { test, expect } from "@playwright/test";
import { NextRequest, NextResponse } from "next/server";
import { withIntegrationAuth } from "../src/lib/integration-route";
import { authenticateMcpRequest } from "../src/lib/mcp/auth";
import { hashIntegrationToken } from "../src/lib/integration-auth";
import type { StoredToken } from "../src/lib/integration-store";

/**
 * Failed bearer-token sign-ins are limited per address.
 *
 * The Integration API counts its per-token budget only after a token has been
 * accepted, so a stranger can never spend a household's budget. The flip side
 * was that requests with made-up tokens were not counted at all, and each one
 * still cost a hash and a database lookup. Now a run of unknown tokens from
 * one address is answered 429 before the lookup, while a request with a real
 * token is never counted and never slowed.
 */

const ORIGIN = "https://kb.example.com";
const GOOD = `kbi_${"g".repeat(43)}`;
// Read from the module when it exists, so the spec also runs (and fails on
// behaviour) against the code from before the limit.
function failureLimit(): number {
  try {
    return (require("../src/lib/auth-failure-limit") as { AUTH_FAILURE_LIMIT: number }).AUTH_FAILURE_LIMIT;
  } catch {
    return 30;
  }
}
const LIMIT = failureLimit();

const row = (over: Partial<StoredToken> = {}): StoredToken => ({
  id: "tok-good", family_id: "fam-1", name: "Home Assistant", scopes: ["family:read"], token_hash: hashIntegrationToken(GOOD),
  expires_at: null, revoked_at: null, last_used_at: new Date().toISOString(), oauth_client_id: null, resource: null, ...over,
});

const ip = () => `198.51.100.${Math.floor(Math.random() * 250)}-${Math.random().toString(36).slice(2, 8)}`;
const bogus = () => `kbi_${Math.random().toString(36).slice(2)}${"x".repeat(30)}`;

function integrationRequest(token: string, address: string) {
  return new NextRequest(`${ORIGIN}/api/integration/v1/family`, {
    headers: { authorization: `Bearer ${token}`, "x-forwarded-for": address },
  });
}

function makeDeps() {
  const deps = {
    lookups: 0,
    lookup: async (hash: string) => {
      deps.lookups++;
      return hash === hashIntegrationToken(GOOD) ? row() : null;
    },
    touch: async () => {},
  };
  return deps;
}

const ok = async () => NextResponse.json({ ok: true });

test.describe("Integration API", () => {
  test("unknown tokens from one address get 429 after the threshold, without a lookup", async () => {
    const deps = makeDeps();
    const attacker = ip();
    for (let i = 0; i < LIMIT; i++) {
      const r = await withIntegrationAuth(integrationRequest(bogus(), attacker), "family:read", ok, deps);
      expect(r.status, `attempt ${i + 1}`).toBe(401);
    }
    const before = deps.lookups;
    const blocked = await withIntegrationAuth(integrationRequest(bogus(), attacker), "family:read", ok, deps);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(deps.lookups, "no database lookup once limited").toBe(before);
  });

  test("a valid token from another address is unaffected", async () => {
    const deps = makeDeps();
    const attacker = ip();
    for (let i = 0; i < LIMIT + 5; i++) await withIntegrationAuth(integrationRequest(bogus(), attacker), "family:read", ok, deps);
    const r = await withIntegrationAuth(integrationRequest(GOOD, ip()), "family:read", ok, deps);
    expect(r.status).toBe(200);
  });

  test("successful requests are never counted", async () => {
    const deps = makeDeps();
    const household = ip();
    for (let i = 0; i < LIMIT * 2; i++) {
      const r = await withIntegrationAuth(integrationRequest(GOOD, household), "family:read", ok, deps);
      expect(r.status).toBe(200);
    }
    // A wrong scope with a real token is a client mistake, not guessing.
    for (let i = 0; i < LIMIT * 2; i++) {
      expect((await withIntegrationAuth(integrationRequest(GOOD, household), "tasks:write", ok, deps)).status).toBe(401);
    }
    const r = await withIntegrationAuth(integrationRequest(bogus(), household), "family:read", ok, deps);
    expect(r.status, "a single unknown token after many good requests is a plain 401").toBe(401);
  });
});

test.describe("MCP endpoint", () => {
  const mcpRequest = (token: string | null, address: string) =>
    new Request(`${ORIGIN}/api/mcp`, {
      method: "POST",
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "x-forwarded-for": address },
    });
  const mcpAuth = (r: Request, lookup: (hash: string) => Promise<StoredToken | null>) =>
    authenticateMcpRequest(r, ORIGIN, lookup, new Date(), async () => {}, async () => true);

  test("unknown tokens from one address get 429 after the threshold; a valid token elsewhere still signs in", async () => {
    const deps = makeDeps();
    const attacker = ip();
    for (let i = 0; i < LIMIT; i++) {
      const r = await mcpAuth(mcpRequest(bogus(), attacker), deps.lookup);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.response.status, `attempt ${i + 1}`).toBe(401);
    }
    const before = deps.lookups;
    const blocked = await mcpAuth(mcpRequest(bogus(), attacker), deps.lookup);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.response.status).toBe(429);
      expect(Number(blocked.response.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    }
    expect(deps.lookups).toBe(before);

    const good = await mcpAuth(mcpRequest(GOOD, ip()), deps.lookup);
    expect(good.ok).toBe(true);
  });

  test("requests without a token (the sign-in discovery) are not counted", async () => {
    const deps = makeDeps();
    const client = ip();
    for (let i = 0; i < LIMIT * 2; i++) {
      const r = await mcpAuth(mcpRequest(null, client), deps.lookup);
      if (!r.ok) expect(r.response.status).toBe(401);
    }
    const good = await mcpAuth(mcpRequest(GOOD, client), deps.lookup);
    expect(good.ok).toBe(true);
  });
});
