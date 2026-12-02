import { test, expect } from "@playwright/test";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import {
  PEER_HEADER,
  peerStamp,
  resolveRequest,
  clientAddress,
  isPublicAddress,
} from "../src/lib/client-ip";
import { installPeerStamp } from "../src/lib/peer-stamp";
import { clientIp } from "../src/lib/rate-limit";
import { requestIsSecure } from "../src/lib/session-cookie";
import { publicOrigin } from "../src/lib/oauth/origin";
import { proxy } from "../src/proxy";
import { INSECURE_TRANSPORT } from "../src/lib/transport-guard";
import { newFamilyRefusal, NEW_FAMILIES_DISABLED } from "../src/lib/family-gate";

/**
 * Internet-exposed installs (three owner decisions, 2026-12):
 *  1. forwarded headers count only when the connection itself came from a
 *     trusted proxy, and X-Forwarded-For is read from the right;
 *  2. sign-ins and access tokens over plain http from a public address are
 *     refused;
 *  3. once a family exists, another one is created only by opt-in.
 */

const PROXY = "172.18.0.2"; // Traefik / Caddy / cloudflared on the docker network
const WAN = "203.0.113.9"; // somebody on the internet
const OTHER_WAN = "198.51.100.7";

/** Request headers as the server sees them: the peer stamp the server adds, plus whatever the client or proxy sent. */
function headers(peer: string | null, extra: Record<string, string> = {}, tls = false): Headers {
  const h = new Headers(extra);
  if (peer !== null) h.set(PEER_HEADER, peerStamp(peer, tls));
  return h;
}

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const before: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    before[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const NO_OVERRIDES = {
  SITE_URL: undefined,
  TIEDENWERK_TRUSTED_PROXIES: undefined,
  TIEDENWERK_ALLOW_INSECURE_WAN: undefined,
  TIEDENWERK_ALLOW_NEW_FAMILIES: undefined,
};

test.describe("client address", () => {
  const cases: Array<[string, string | null, Record<string, string>, Record<string, string | undefined>, string | null]> = [
    ["a direct connection is the client", WAN, {}, {}, WAN],
    ["a forged X-Forwarded-For from a public peer is ignored", WAN, { "x-forwarded-for": "10.0.0.1" }, {}, WAN],
    ["so are X-Real-IP and CF-Connecting-IP", WAN, { "x-real-ip": "127.0.0.1", "cf-connecting-ip": "192.168.1.2" }, {}, WAN],
    ["through a proxy on the docker network, the forwarded client", PROXY, { "x-forwarded-for": OTHER_WAN }, {}, OTHER_WAN],
    ["an appending proxy: the client's own prefix is skipped, right-most untrusted wins",
      PROXY, { "x-forwarded-for": `1.2.3.4, ${OTHER_WAN}` }, {}, OTHER_WAN],
    ["a chain of proxies is walked from the right",
      "127.0.0.1", { "x-forwarded-for": `9.9.9.9, ${OTHER_WAN}, 10.0.0.5, 192.168.1.2` }, {}, OTHER_WAN],
    ["a LAN client through the proxy stays the LAN client", PROXY, { "x-forwarded-for": "192.168.1.50" }, {}, "192.168.1.50"],
    ["ports, brackets and v4-mapped forms are normalised",
      "::ffff:172.18.0.2", { "x-forwarded-for": "[2001:db8::1]:443, 198.51.100.7:51234" }, {}, OTHER_WAN],
    ["IPv6 through a proxy", "fd00::5", { "x-forwarded-for": "2001:db8::1" }, {}, "2001:db8::1"],
    ["X-Real-IP from a trusted proxy that sends no X-Forwarded-For", PROXY, { "x-real-ip": OTHER_WAN }, {}, OTHER_WAN],
    ["CF-Connecting-IP from a trusted proxy (cloudflared) without X-Forwarded-For", PROXY, { "cf-connecting-ip": OTHER_WAN }, {}, OTHER_WAN],
    ["no forwarded header at all through a proxy: the proxy", PROXY, {}, {}, PROXY],
    ["TIEDENWERK_TRUSTED_PROXIES replaces the default: a listed public proxy is trusted",
      "203.0.113.1", { "x-forwarded-for": OTHER_WAN }, { TIEDENWERK_TRUSTED_PROXIES: "203.0.113.1" }, OTHER_WAN],
    ["…and the private ranges are no longer trusted",
      PROXY, { "x-forwarded-for": OTHER_WAN }, { TIEDENWERK_TRUSTED_PROXIES: "203.0.113.1" }, PROXY],
    ["CIDRs, v4 and v6, with spaces",
      "2001:db8:1::9", { "x-forwarded-for": OTHER_WAN }, { TIEDENWERK_TRUSTED_PROXIES: " 203.0.113.0/24 , 2001:db8:1::/48" }, OTHER_WAN],
    ["none trusts nothing, not even loopback",
      "127.0.0.1", { "x-forwarded-for": OTHER_WAN }, { TIEDENWERK_TRUSTED_PROXIES: "none" }, "127.0.0.1"],
    ["no peer stamp: unknown, whatever the headers say", null, { "x-forwarded-for": OTHER_WAN, "x-real-ip": OTHER_WAN }, {}, null],
  ];
  for (const [name, peer, extra, env, expected] of cases) {
    test(name, () => {
      withEnv({ ...NO_OVERRIDES, ...env }, () => {
        expect(clientAddress(headers(peer, extra))).toBe(expected);
      });
    });
  }

  test("a peer stamp the client wrote itself is ignored", () => {
    const forged = new Headers({ [PEER_HEADER]: `0000 http 127.0.0.1`, "x-forwarded-for": OTHER_WAN });
    expect(resolveRequest(forged).peer).toBeNull();
    expect(clientAddress(forged)).toBeNull();
  });

  test("the rate limiter keys on the same address", () => {
    withEnv(NO_OVERRIDES, () => {
      const req = (h: Headers) => ({ headers: h }) as never;
      expect(clientIp(req(headers(WAN, { "x-forwarded-for": "1.2.3.4" })))).toBe(WAN);
      expect(clientIp(req(headers(PROXY, { "x-forwarded-for": `1.2.3.4, ${OTHER_WAN}` })))).toBe(OTHER_WAN);
      expect(clientIp(req(new Headers({ "x-forwarded-for": "1.2.3.4" })))).toBe("unknown");
    });
  });

  test("public or not", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "100.64.0.1", "100.127.255.254",
      "169.254.1.1", "::1", "fd12:3456::1", "fc00::1", "fe80::1"]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
    for (const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "203.0.113.9", "2001:db8::1", "2a00:1450::1", "not-an-ip"]) {
      expect(isPublicAddress(ip), ip).toBe(true);
    }
  });

  test("the server stamps every request with the real peer, over anything the client sent", async () => {
    installPeerStamp();
    let seen: string | undefined;
    const server = createServer((req, res) => {
      seen = clientAddress(new Headers(req.headers as Record<string, string>)) ?? undefined;
      res.end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve, reject) => {
      const r = httpRequest(
        { host: "127.0.0.1", port, path: "/", headers: { [PEER_HEADER]: `x http ${WAN}`, "x-forwarded-for": OTHER_WAN } },
        (res) => { res.resume(); res.on("end", resolve); },
      );
      r.on("error", reject);
      r.end();
    });
    server.close();
    // Loopback is a trusted proxy by default, so the forwarded address counts —
    // but only because the stamp the server wrote says loopback; the forged
    // stamp's public address was overwritten.
    expect(seen).toBe(OTHER_WAN);
    withEnv({ TIEDENWERK_TRUSTED_PROXIES: "none" }, () => {
      const h = new Headers({ [PEER_HEADER]: peerStamp("127.0.0.1", false), "x-forwarded-for": OTHER_WAN });
      expect(clientAddress(h)).toBe("127.0.0.1");
    });
  });
});

test.describe("forwarded scheme and host", () => {
  const nextReq = (h: Headers) => ({ headers: h, nextUrl: { protocol: "http:" } });

  test("the session cookie is Secure for a forwarded https only from a trusted proxy", () => {
    withEnv(NO_OVERRIDES, () => {
      expect(requestIsSecure(nextReq(headers(PROXY, { "x-forwarded-proto": "https" })))).toBe(true);
      expect(requestIsSecure(nextReq(headers(WAN, { "x-forwarded-proto": "https" })))).toBe(false);
      expect(requestIsSecure(nextReq(headers(WAN, {}, true)))).toBe(true);
    });
  });

  test("the public origin ignores a forwarded host and scheme from an untrusted peer", () => {
    withEnv(NO_OVERRIDES, () => {
      const forged = { host: "kb.example.com", "x-forwarded-host": "evil.example", "x-forwarded-proto": "https" };
      expect(publicOrigin(headers(WAN, forged), "http://kb.example.com", undefined)).toBe("http://kb.example.com");
      expect(publicOrigin(headers(PROXY, forged), "http://kb.example.com", undefined)).toBe("https://evil.example");
      // A direct TLS connection is https without any header.
      expect(publicOrigin(headers(WAN, { host: "kb.example.com" }, true), "http://kb.example.com", undefined)).toBe("https://kb.example.com");
    });
  });
});

test.describe("plain http from the internet", () => {
  type Scenario = { name: string; peer: string; extra?: Record<string, string>; tls?: boolean; env?: Record<string, string>; refused: boolean };
  const scenarios: Scenario[] = [
    { name: "public, direct, http", peer: WAN, refused: true },
    { name: "public through a proxy that says http", peer: PROXY, extra: { "x-forwarded-for": OTHER_WAN, "x-forwarded-proto": "http" }, refused: true },
    { name: "public through a proxy that sends no scheme", peer: PROXY, extra: { "x-forwarded-for": OTHER_WAN }, refused: true },
    { name: "public, direct, with a forged forwarded https", peer: WAN, extra: { "x-forwarded-proto": "https" }, refused: true },
    { name: "public, direct, forged LAN address", peer: WAN, extra: { "x-forwarded-for": "192.168.1.2", "x-real-ip": "10.0.0.1" }, refused: true },
    { name: "public through an https proxy", peer: PROXY, extra: { "x-forwarded-for": OTHER_WAN, "x-forwarded-proto": "https" }, refused: false },
    { name: "public, direct TLS", peer: WAN, tls: true, refused: false },
    { name: "home network, http", peer: "192.168.1.20", refused: false },
    { name: "LAN client through the proxy, http", peer: PROXY, extra: { "x-forwarded-for": "192.168.1.20" }, refused: false },
    { name: "Tailscale (CGNAT), http", peer: "100.101.102.103", refused: false },
    { name: "loopback (the updater, the desktop app's health check), http", peer: "127.0.0.1", refused: false },
    { name: "public, http, with TIEDENWERK_ALLOW_INSECURE_WAN=true", peer: WAN, env: { TIEDENWERK_ALLOW_INSECURE_WAN: "true" }, refused: false },
  ];
  const gated: Array<[string, string, Record<string, string>?]> = [
    ["GET", "/api/integration/v1/events", { authorization: "Bearer tw_x" }],
    ["POST", "/api/mcp", { authorization: "Bearer x" }],
    ["POST", "/api/oauth/token"],
    ["POST", "/api/oauth/register"],
    ["GET", "/api/oauth/authorize"],
    ["POST", "/api/oauth/consent"],
    ["POST", "/api/session/join"],
    ["POST", "/api/session/create"],
    ["POST", "/api/session/resume"],
    ["POST", "/api/session/recognize"],
    ["POST", "/api/pin"],
    ["POST", "/api/desktop/pin"],
    ["POST", "/api/setup/complete"],
    ["PUT", "/api/setup/instance"],
    ["POST", "/api/import"],
  ];

  const run = (method: string, path: string, s: Scenario, extra: Record<string, string> = {}) =>
    withEnv({ ...NO_OVERRIDES, ...(s.env ?? {}) }, () =>
      proxy(new NextRequest(`http://kb.example.com${path}`, { method, headers: headers(s.peer, { ...(s.extra ?? {}), ...extra }, s.tls) })));

  for (const s of scenarios) {
    test(`${s.name}: ${s.refused ? "refused" : "allowed"}`, async () => {
      for (const [method, path, extra] of gated) {
        const res = await run(method, path, s, extra);
        if (s.refused) {
          expect(res.status, `${method} ${path}`).toBe(403);
          const body = await res.json();
          expect(body.error, path).toBe(INSECURE_TRANSPORT);
          expect(body.message, path).toMatch(/https/);
        } else {
          expect(res.status, `${method} ${path}`).not.toBe(403);
        }
      }
    });
  }

  test("health, pages and the welcome screen's status keep working over http from anywhere", async () => {
    const s = scenarios[0];
    for (const [method, path] of [["GET", "/api/health"], ["GET", "/api/setup/status"], ["GET", "/"], ["GET", "/join"], ["GET", "/calendar"], ["GET", "/api/version-check"]]) {
      expect((await run(method, path, s)).status, path).not.toBe(403);
    }
  });

  test("a TLS proxy that sends no X-Forwarded-Proto counts as https for the host SITE_URL names, as publicOrigin does", async () => {
    const s: Scenario = { name: "", peer: PROXY, extra: { "x-forwarded-for": OTHER_WAN, host: "kb.example.com" }, env: { SITE_URL: "https://kb.example.com" }, refused: false };
    expect((await run("POST", "/api/session/join", s)).status).not.toBe(403);
    // Not for another host, not for a public peer talking to us directly.
    expect((await run("POST", "/api/session/join", { ...s, env: { SITE_URL: "https://other.example.com" } })).status).toBe(403);
    expect((await run("POST", "/api/session/join", { ...s, peer: WAN })).status).toBe(403);
  });

  test("trailing slashes don't slip past", async () => {
    expect((await run("POST", "/api/session/join/", scenarios[0])).status).toBe(403);
    expect((await run("GET", "/api/integration/v1/events/", scenarios[0], { authorization: "Bearer x" })).status).toBe(403);
  });
});

test.describe("new families once one exists", () => {
  test("a first install creates its family as before", () => {
    expect(newFamilyRefusal(0, {})).toBeNull();
  });

  test("with a family, another one is refused with a reason a person can read", () => {
    for (const n of [1, 2, 40]) {
      const r = newFamilyRefusal(n, {});
      expect(r?.status).toBe(403);
      expect(r?.body.error).toBe(NEW_FAMILIES_DISABLED);
      expect(r?.body.message).toMatch(/already has a family/);
      expect(r?.body.message).toMatch(/join code/);
    }
  });

  test("a count that failed refuses too, rather than guess", () => {
    expect(newFamilyRefusal(null, {})?.status).toBe(403);
  });

  test("TIEDENWERK_ALLOW_NEW_FAMILIES=true opts in (a public demo, several households)", () => {
    expect(newFamilyRefusal(3, { TIEDENWERK_ALLOW_NEW_FAMILIES: "true" })).toBeNull();
    expect(newFamilyRefusal(3, { TIEDENWERK_ALLOW_NEW_FAMILIES: "TRUE" })).toBeNull();
    for (const v of ["", "false", "0", "yes please"]) {
      expect(newFamilyRefusal(3, { TIEDENWERK_ALLOW_NEW_FAMILIES: v })?.status, v).toBe(403);
    }
  });

  const src = (p: string) => readFileSync(join(__dirname, "..", "src", "app", "api", ...p.split("/"), "route.ts"), "utf8");

  test("both routes that make a new family check before they write anything", () => {
    const create = src("session/create");
    expect(create).toContain("newFamilyRefusal(");
    expect(create.indexOf("newFamilyRefusal(")).toBeLessThan(create.indexOf("insertFamilyWithRegion(supabase"));

    const imp = src("import");
    expect(imp).toContain("newFamilyRefusal(");
    expect(imp.indexOf("newFamilyRefusal(")).toBeLessThan(imp.indexOf("await request.text()"));
    expect(imp.indexOf("newFamilyRefusal(")).toBeLessThan(imp.indexOf('.from("families")'));
  });

  test("joining and resuming an existing family are untouched", () => {
    for (const p of ["session/join", "session/resume", "session/recognize"]) {
      expect(src(p), p).not.toContain("newFamilyRefusal");
    }
  });

  test("the welcome screen is told, so it can say so instead of failing", () => {
    const status = src("setup/status");
    expect(status).toContain("newFamiliesAllowed");
    const joinPage = readFileSync(join(__dirname, "..", "src", "app", "join", "page.tsx"), "utf8");
    expect(joinPage).toContain("newFamiliesAllowed");
    expect(joinPage).toContain('t("newFamiliesClosed")');
  });
});
