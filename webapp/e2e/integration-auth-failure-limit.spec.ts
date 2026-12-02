import { test, expect } from "@playwright/test";
import { NextRequest, NextResponse } from "next/server";
import { withIntegrationAuth } from "../src/lib/integration-route";
import { authenticateMcpRequest } from "../src/lib/mcp/auth";
import { hashIntegrationToken } from "../src/lib/integration-auth";
import type { StoredToken } from "../src/lib/integration-store";
import * as rateLimit from "../src/lib/rate-limit";
import { markInProcessRequest } from "../src/lib/auth-failure-limit";
import { PEER_HEADER, peerStamp } from "../src/lib/client-ip";
import { randomBytes, randomInt } from "node:crypto";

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

// A real address (the limit skips anything else), unique per call. It reaches
// the route as the connection's own address (the peer stamp the server writes,
// lib/peer-stamp.ts); a bare X-Forwarded-For is only believed from a proxy.
const octet = () => randomInt(254) + 1;
const peer = (address: string) => ({ [PEER_HEADER]: peerStamp(address, false) });
const ip = () => `10.${octet()}.${octet()}.${octet()}`;
const bogus = () => `kbi_${randomBytes(8).toString("hex")}${"x".repeat(30)}`;

function integrationRequest(token: string, address: string) {
  return new NextRequest(`${ORIGIN}/api/integration/v1/family`, {
    headers: { authorization: `Bearer ${token}`, ...peer(address) },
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
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...peer(address) },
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

test.describe("without a real client address the limit fails open", () => {
  const noAddress = (token: string, xff?: string) =>
    new NextRequest(`${ORIGIN}/api/integration/v1/family`, {
      headers: { authorization: `Bearer ${token}`, ...(xff !== undefined ? { "x-forwarded-for": xff } : {}) },
    });

  for (const [label, xff] of [["no forwarding header", undefined], ["a forged 'unknown'", "unknown"], ["garbage", "not-an-address"]] as const) {
    test(`${label}: unknown tokens are neither refused nor counted, and a valid token still works`, async () => {
      const deps = makeDeps();
      for (let i = 0; i < LIMIT + 10; i++) {
        const r = await withIntegrationAuth(noAddress(bogus(), xff), "family:read", ok, deps);
        expect(r.status, `attempt ${i + 1}`).toBe(401);
      }
      expect(deps.lookups, "every request was looked up, none refused early").toBe(LIMIT + 10);
      expect((await withIntegrationAuth(noAddress(GOOD, xff), "family:read", ok, deps)).status).toBe(200);
    });
  }

  test("the MCP endpoint, too", async () => {
    const deps = makeDeps();
    const r = (token: string) => new Request(`${ORIGIN}/api/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    for (let i = 0; i < LIMIT + 10; i++) {
      const res = await authenticateMcpRequest(r(bogus()), ORIGIN, deps.lookup, new Date(), async () => {}, async () => true);
      if (!res.ok) expect(res.response.status, `attempt ${i + 1}`).toBe(401);
    }
    expect((await authenticateMcpRequest(r(GOOD), ORIGIN, deps.lookup, new Date(), async () => {}, async () => true)).ok).toBe(true);
  });
});

test.describe("a token known to be valid is never refused by the failure limit", () => {
  test("a forged address flooded with unknown tokens does not lock out the client really there", async () => {
    const deps = makeDeps();
    const homeAssistant = `192.168.1.${10 + randomInt(200)}`;
    // Home Assistant polls; its token is seen.
    expect((await withIntegrationAuth(integrationRequest(GOOD, homeAssistant), "family:read", ok, deps)).status).toBe(200);
    // Someone sends unknown tokens claiming that address.
    for (let i = 0; i < LIMIT + 5; i++) await withIntegrationAuth(integrationRequest(bogus(), homeAssistant), "family:read", ok, deps);
    expect((await withIntegrationAuth(integrationRequest(bogus(), homeAssistant), "family:read", ok, deps)).status, "the flood itself is limited").toBe(429);
    // Home Assistant's next poll still goes through, and is still looked up.
    const before = deps.lookups;
    expect((await withIntegrationAuth(integrationRequest(GOOD, homeAssistant), "family:read", ok, deps)).status).toBe(200);
    expect(deps.lookups, "the real lookup still ran").toBe(before + 1);
  });

  test("revoking that token still takes effect at once", async () => {
    const address = `192.168.2.${10 + randomInt(200)}`;
    let revoked = false;
    let lookups = 0;
    const lookup = async (hash: string) => {
      lookups++;
      return hash === hashIntegrationToken(GOOD) ? row(revoked ? { revoked_at: new Date().toISOString() } : {}) : null;
    };
    const deps = { lookup, touch: async () => {} };
    expect((await withIntegrationAuth(integrationRequest(GOOD, address), "family:read", ok, deps)).status).toBe(200);
    for (let i = 0; i < LIMIT + 5; i++) await withIntegrationAuth(integrationRequest(bogus(), address), "family:read", ok, deps);
    revoked = true;
    expect((await withIntegrationAuth(integrationRequest(GOOD, address), "family:read", ok, deps)).status).toBe(401);
    expect(lookups).toBeGreaterThan(LIMIT);
  });

  test("the MCP endpoint, too", async () => {
    const deps = makeDeps();
    const address = `192.168.3.${10 + randomInt(200)}`;
    const r = (token: string) =>
      new Request(`${ORIGIN}/api/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, ...peer(address) } });
    const call = (token: string) => authenticateMcpRequest(r(token), ORIGIN, deps.lookup, new Date(), async () => {}, async () => true);
    expect((await call(GOOD)).ok).toBe(true);
    for (let i = 0; i < LIMIT + 5; i++) await call(bogus());
    const flood = await call(bogus());
    expect(!flood.ok && flood.response.status).toBe(429);
    expect((await call(GOOD)).ok).toBe(true);
  });
});

test("an in-process request skips the check and the count; the same request from outside is limited", async () => {
  const deps = makeDeps();
  const address = ip();
  const inProcess = () => {
    const r = integrationRequest(bogus(), address);
    markInProcessRequest(r);
    return r;
  };
  // Marked requests are never counted...
  for (let i = 0; i < LIMIT + 5; i++) expect((await withIntegrationAuth(inProcess(), "family:read", ok, deps)).status).toBe(401);
  expect((await withIntegrationAuth(integrationRequest(bogus(), address), "family:read", ok, deps)).status, "nothing was counted").toBe(401);
  // ...and never refused, once unmarked ones have used up the address.
  for (let i = 0; i < LIMIT + 5; i++) await withIntegrationAuth(integrationRequest(bogus(), address), "family:read", ok, deps);
  expect((await withIntegrationAuth(integrationRequest(bogus(), address), "family:read", ok, deps)).status).toBe(429);
  expect((await withIntegrationAuth(inProcess(), "family:read", ok, deps)).status).toBe(401);
});

test("knownClientIp accepts addresses and nothing else", () => {
  const knownClientIp = (rateLimit as { knownClientIp?: (r: unknown) => string | null }).knownClientIp;
  expect(typeof knownClientIp, "exported").toBe("function");
  const req = (xff?: string) => new NextRequest(`${ORIGIN}/`, { headers: xff ? { "x-forwarded-for": xff } : {} });
  // Through a proxy on the home network: its X-Forwarded-For is believed.
  const viaProxy = (xff: string) => new NextRequest(`${ORIGIN}/`, { headers: { "x-forwarded-for": xff, ...peer("10.0.0.2") } });
  expect(knownClientIp!(viaProxy("203.0.113.9, 10.0.0.1"))).toBe("203.0.113.9");
  expect(knownClientIp!(viaProxy("2001:db8::1"))).toBe("2001:db8::1");
  expect(knownClientIp!(req())).toBeNull();
  expect(knownClientIp!(req("unknown"))).toBeNull();
  expect(knownClientIp!(req("<script>"))).toBeNull();
});
