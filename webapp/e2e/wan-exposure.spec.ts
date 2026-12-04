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
import {
  isGuardedPath,
  isInsecureWan,
  INSECURE_TRANSPORT,
  INSECURE_TRANSPORT_WIKI,
  TRANSPORT_HEADER,
  insecureTransportRefusal,
  transportVerdict,
} from "../src/lib/transport-guard";
import { countFamilies, newFamilyRefusal, NEW_FAMILIES_DISABLED } from "../src/lib/family-gate";
import { setupStatusBody } from "../src/lib/setup-status";
import { upstreamRequestHeaders } from "../src/lib/rest-proxy";
import { config as proxyConfig } from "../src/proxy";
import type { NetworkInterfaceInfo } from "node:os";
import { isGuardedRequest } from "../src/lib/transport-guard";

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
    // Anything else carrying the session cookie or a token: routes that answer
    // with a secret or take the settings PIN, and the database proxy.
    ["POST", "/api/integration-tokens", { cookie: "tiedenwerk_session=s" }],
    ["GET", "/api/session/token", { cookie: "tiedenwerk_session=s" }],
    ["POST", "/api/family/join-code", { cookie: "theme=dark; tiedenwerk_session=s" }],
    ["POST", "/api/assistant-actions/3f0e2a54-6a39-4a8e-9a43-0a7c5b9f8d11", { cookie: "tiedenwerk_session=s" }],
    ["PUT", "/api/assistants/3f0e2a54-6a39-4a8e-9a43-0a7c5b9f8d11/trust", { cookie: "tiedenwerk_session=s" }],
    ["POST", "/api/scheduled-backup", { cookie: "tiedenwerk_session=s" }],
    ["GET", "/api/scheduled-backup/download", { cookie: "tiedenwerk_session=s" }],
    ["GET", "/api/old-database", { cookie: "kinboard_session=s" }],
    ["DELETE", "/api/devices/3f0e2a54-6a39-4a8e-9a43-0a7c5b9f8d11", { cookie: "tiedenwerk_session=s" }],
    ["POST", "/api/recycle-bin/notes/3f0e2a54-6a39-4a8e-9a43-0a7c5b9f8d11/restore", { cookie: "tiedenwerk_session=s" }],
    ["GET", "/rest/v1/events", { authorization: "Bearer x" }],
    ["GET", "/rest/v1/events"],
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

// ---------------------------------------------------------------- review round

const CF_EDGE = "104.16.0.10"; // in Cloudflare's 104.16.0.0/13

test.describe("TIEDENWERK_TRUSTED_PROXIES keywords", () => {
  const cases: Array<[string, string, Record<string, string>, string | undefined, string]> = [
    ["cloudflare: an orange-cloud edge's CF-Connecting-IP is the client",
      CF_EDGE, { "cf-connecting-ip": OTHER_WAN, "x-forwarded-for": `1.2.3.4, ${OTHER_WAN}` }, "private,cloudflare", OTHER_WAN],
    ["cloudflare in IPv6", "2606:4700::6810:1", { "cf-connecting-ip": "2001:db8::7" }, "cloudflare", "2001:db8::7"],
    ["cloudflare behind a local proxy: XFF walks past the edge", PROXY, { "x-forwarded-for": `1.2.3.4, ${OTHER_WAN}, ${CF_EDGE}` }, "private,cloudflare", OTHER_WAN],
    ["without the keyword an edge is just a public peer", CF_EDGE, { "cf-connecting-ip": OTHER_WAN }, undefined, CF_EDGE],
    ["CF-Connecting-IP from a peer that isn't Cloudflare is not believed over X-Forwarded-For",
      PROXY, { "cf-connecting-ip": "9.9.9.9", "x-forwarded-for": OTHER_WAN }, "private,cloudflare", OTHER_WAN],
    ["cloudflare alone replaces the default: a docker-network proxy is no longer trusted",
      PROXY, { "x-forwarded-for": OTHER_WAN }, "cloudflare", PROXY],
    ["keywords mix with CIDRs and are case-insensitive", "203.0.113.1", { "x-forwarded-for": OTHER_WAN }, "Private, 203.0.113.0/24", OTHER_WAN],
    ["private is the default spelled out", PROXY, { "x-forwarded-for": OTHER_WAN }, "private", OTHER_WAN],
  ];
  for (const [name, peer, extra, value, expected] of cases) {
    test(name, () => {
      withEnv({ ...NO_OVERRIDES, TIEDENWERK_TRUSTED_PROXIES: value }, () => {
        expect(clientAddress(headers(peer, extra))).toBe(expected);
      });
    });
  }

  test("orange cloud straight to the app: the edge's own connection decides, not its X-Forwarded-Proto", async () => {
    // Cloudflare sends the visitor's scheme (https) in X-Forwarded-Proto in
    // every SSL mode. In Flexible the edge-to-server leg is plain http across
    // the internet; only the connection itself shows that.
    const env = { ...NO_OVERRIDES, TIEDENWERK_TRUSTED_PROXIES: "private,cloudflare" };
    const go = (tls: boolean, extraEnv: Record<string, string> = {}) => withEnv({ ...env, ...extraEnv }, () =>
      proxy(new NextRequest("http://kb.example.com/api/session/join", {
        method: "POST",
        headers: headers(CF_EDGE, { "cf-connecting-ip": OTHER_WAN, "x-forwarded-proto": "https", host: "kb.example.com" }, tls),
      })));
    expect((await go(false)).status, "Flexible").toBe(403);
    expect((await go(true)).status, "Full (strict), TLS to the server").not.toBe(403);
    expect((await go(false, { TIEDENWERK_ALLOW_INSECURE_WAN: "true" })).status, "opted out").not.toBe(403);
    expect((await go(false, { SITE_URL: "https://kb.example.com" })).status, "Flexible, SITE_URL https").toBe(403);
  });

  test("orange cloud to a local TLS proxy, or a Tunnel: the local proxy's X-Forwarded-Proto counts", async () => {
    const env = { ...NO_OVERRIDES, TIEDENWERK_TRUSTED_PROXIES: "private,cloudflare" };
    const res = await withEnv(env, () => proxy(new NextRequest("http://kb.example.com/api/session/join", {
      method: "POST",
      headers: headers(PROXY, { "x-forwarded-for": `${OTHER_WAN}, ${CF_EDGE}`, "x-forwarded-proto": "https" }),
    })));
    expect(res.status).not.toBe(403);
    // A Tunnel: cloudflared on the docker network, the default list.
    const tunnel = await withEnv(NO_OVERRIDES, () => proxy(new NextRequest("http://kb.example.com/api/session/join", {
      method: "POST",
      headers: headers(PROXY, { "x-forwarded-for": OTHER_WAN, "x-forwarded-proto": "https", "cf-connecting-ip": OTHER_WAN }),
    })));
    expect(tunnel.status).not.toBe(403);
  });
});

test.describe("global IPv6 on the home network", () => {
  const ifaces = {
    eth0: [
      { address: "192.168.1.10", family: "IPv4", internal: false, netmask: "255.255.255.0" },
      { address: "2001:db8:5:6::10", family: "IPv6", internal: false, netmask: "ffff:ffff:ffff:ffff::" },
      { address: "fe80::1", family: "IPv6", internal: false, netmask: "ffff:ffff:ffff:ffff::" },
    ],
    lo: [{ address: "::1", family: "IPv6", internal: true, netmask: "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff" }],
  } as unknown as NodeJS.Dict<NetworkInterfaceInfo[]>;

  test("a client in the same /64 as one of the server's own global addresses is at home", () => {
    expect(isPublicAddress("2001:db8:5:6::99", ifaces)).toBe(false);
    expect(isPublicAddress("2001:db8:5:6:aaaa:bbbb:cccc:dddd", ifaces)).toBe(false);
    expect(isPublicAddress("2001:db8:5:7::99", ifaces)).toBe(true);
    expect(isPublicAddress("2001:db8:5:6::99", {})).toBe(true);
  });

  test("so it isn't refused over http", () => {
    withEnv(NO_OVERRIDES, () => {
      const req = (ip: string) => ({ headers: headers(ip), pathname: "/api/session/join" });
      expect(insecureTransportRefusal(req("2001:db8:5:6::99"), process.env, ifaces)).toBeNull();
      expect(insecureTransportRefusal(req("2001:db8:9::1"), process.env, ifaces)?.status).toBe(403);
    });
  });
});

test.describe("malformed forwarded values from a trusted proxy", () => {
  const cases: Array<[string, Record<string, string>, string]> = [
    ["X-Forwarded-For: unknown falls back to the peer", { "x-forwarded-for": "unknown" }, PROXY],
    ["junk ends the walk: nothing left of it is believed", { "x-forwarded-for": `${OTHER_WAN}, garbage` }, PROXY],
    ["junk right of a trusted hop: the last address walked through", { "x-forwarded-for": `8.8.8.8, junk, 192.168.1.50` }, "192.168.1.50"],
    ["junk past an untrusted address doesn't matter: that address is the client", { "x-forwarded-for": `unknown, ${OTHER_WAN}` }, OTHER_WAN],
    ["junk left of trusted hops only", { "x-forwarded-for": `8.8.8.8, unknown, 10.0.0.7, 192.168.1.50` }, "10.0.0.7"],
    ["a garbage X-Real-IP falls back to the peer", { "x-real-ip": "not-an-ip" }, PROXY],
  ];
  for (const [name, extra, expected] of cases) {
    test(name, () => withEnv(NO_OVERRIDES, () => expect(clientAddress(headers(PROXY, extra))).toBe(expected)));
  }

  test("a LAN client behind a proxy that writes 'unknown' is not refused", async () => {
    const res = await withEnv(NO_OVERRIDES, () => proxy(new NextRequest("http://kb.example.com/api/session/join", {
      method: "POST", headers: headers(PROXY, { "x-forwarded-for": "unknown" }) })));
    expect(res.status).not.toBe(403);
  });
});

test.describe("the welcome screen's status and the family count", () => {
  test("a count that failed keeps Create visible and leaves the decision to the create route", () => {
    const body = setupStatusBody(null, false, {});
    expect(body.hasFamilies).toBe(true);
    expect(body.newFamiliesAllowed).toBeNull();
    expect(setupStatusBody(0, false, {}).newFamiliesAllowed).toBe(true);
    expect(setupStatusBody(2, false, {}).newFamiliesAllowed).toBe(false);
    expect(setupStatusBody(2, false, { TIEDENWERK_ALLOW_NEW_FAMILIES: "true" }).newFamiliesAllowed).toBe(true);
  });

  test("countFamilies fails closed: no count is an error, not zero", async () => {
    const db = (r: { count: number | null; error: unknown }) => ({ from: () => ({ select: async () => r }) }) as never;
    expect(await countFamilies(db({ count: null, error: null }))).toBeNull();
    expect(await countFamilies(db({ count: 3, error: { message: "x" } }))).toBeNull();
    expect(await countFamilies(db({ count: 0, error: null }))).toBe(0);
  });
});

test.describe("the proxy runs for every API path", () => {
  // The matcher sources as Next compiles them: path-to-regexp, Next's own
  // copy. (Next's getMiddlewareMatchers wraps the same thing with data-route
  // suffixes, and loading it in a spec process breaks NextResponse for the
  // specs after it.)
  const { pathToRegexp } = require("next/dist/compiled/path-to-regexp") as { pathToRegexp: (s: string) => RegExp };
  const matchers = (proxyConfig.matcher as string[]).map((m) => pathToRegexp(m));
  const matches = (path: string) => matchers.some((m) => m.test(path));

  test("including API paths that end like an image", () => {
    for (const p of ["/api/integration/v1/recipes/x.png", "/api/mcp/a.svg", "/api/session/join", "/api/health"]) {
      expect(matches(p), p).toBe(true);
    }
  });

  test("except the archive restore, which streams and checks transport itself", () => {
    // Next buffers a body for the proxy and cuts it off past 26 MB.
    expect(matches("/api/import/archive")).toBe(false);
    expect(matches("/api/import")).toBe(true);
    expect(matches("/api/import/archive/x")).toBe(true);
    expect(isGuardedPath("/api/import/archive")).toBe(true);
    const route = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "src", "app", "api", "import", "archive", "route.ts"), "utf8") as string;
    expect(route).toContain("insecureTransportRefusal({ headers: request.headers, pathname: request.nextUrl.pathname })");
  });

  test("static files still skip it", () => {
    for (const p of ["/logo.png", "/icons/a.svg", "/_next/static/chunk.js", "/favicon.ico"]) {
      expect(matches(p), p).toBe(false);
    }
    expect(matches("/calendar")).toBe(true);
  });
});

test.describe("one verdict for the proxy and the banner", () => {
  test("the proxy passes its verdict on; a route reads it even after Next filled in X-Forwarded-Proto", async () => {
    const env = { ...NO_OVERRIDES, SITE_URL: "https://kb.example.com" };
    const viaProxy = async (extra: Record<string, string>) => {
      const res = await withEnv(env, () => proxy(new NextRequest("http://kb.example.com/api/setup/status", { headers: headers(PROXY, extra) })));
      return res.headers.get(`x-middleware-request-${TRANSPORT_HEADER}`);
    };
    // A TLS proxy without X-Forwarded-Proto, for SITE_URL's host: secure.
    const ok = await viaProxy({ "x-forwarded-for": OTHER_WAN, host: "kb.example.com" });
    expect(ok).toBeTruthy();
    expect(transportVerdict(new Headers({ [TRANSPORT_HEADER]: ok!, "x-forwarded-proto": "http" }))).toBe(false);
    // Plain http from the internet: insecure.
    const bad = await viaProxy({ "x-forwarded-for": OTHER_WAN, "x-forwarded-proto": "http" });
    expect(transportVerdict(new Headers({ [TRANSPORT_HEADER]: bad! }))).toBe(true);
  });

  test("a verdict the client wrote itself is ignored", () => {
    expect(transportVerdict(new Headers({ [TRANSPORT_HEADER]: "0000 secure" }))).toBeNull();
  });

  test("the refusal points at the wiki section", async () => {
    const res = await withEnv(NO_OVERRIDES, () => proxy(new NextRequest("http://kb.example.com/api/session/join", { method: "POST", headers: headers(WAN) })));
    const body = await res.json();
    expect(body.message).toContain(INSECURE_TRANSPORT_WIKI);
    expect(INSECURE_TRANSPORT_WIKI).toMatch(/Security-and-Threat-Model#exposing-tiedenwerk-to-the-internet$/);
    expect(body.message).not.toMatch(/sends X-Forwarded-Proto/);
  });
});

test("PostgREST never sees the peer stamp or the verdict", () => {
  const out = upstreamRequestHeaders(new Headers({ [PEER_HEADER]: peerStamp(PROXY, false), [TRANSPORT_HEADER]: "x secure", accept: "application/json" }));
  expect(out.get(PEER_HEADER)).toBeNull();
  expect(out.get(TRANSPORT_HEADER)).toBeNull();
  expect(out.get("accept")).toBe("application/json");
});

test.describe("X-Forwarded-Proto that Next filled in is not the proxy's", () => {
  // Next 16 fills in a missing `x-forwarded-proto: http` (and -host, -port,
  // -for): for the routes under `next start` (after the proxy), and already
  // for the proxy under `next dev`. Whether the request itself carried it is
  // in the peer stamp.
  const env = { ...NO_OVERRIDES, SITE_URL: "https://kb.example.com" };
  const asNextHandsItOn = (sentXfp: boolean) => new Headers({
    [PEER_HEADER]: peerStamp(PROXY, false, sentXfp),
    "x-forwarded-for": OTHER_WAN,
    "x-forwarded-proto": "http",
    "x-forwarded-host": "kb.example.com",
    host: "kb.example.com",
  });

  test("a TLS proxy that sent none still gets the SITE_URL allowance", () => {
    expect(isInsecureWan(asNextHandsItOn(false), env)).toBe(false);
  });

  test("a proxy that did send http is refused as before", () => {
    expect(isInsecureWan(asNextHandsItOn(true), env)).toBe(true);
  });

  test("the server's stamp records whether the request carried one", async () => {
    installPeerStamp();
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(String(req.headers[PEER_HEADER]).split(" ")[3]);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    const hit = (h: Record<string, string>) => new Promise<void>((resolve, reject) => {
      const r = httpRequest({ host: "127.0.0.1", port, path: "/", headers: h }, (res) => { res.resume(); res.on("end", resolve); });
      r.on("error", reject);
      r.end();
    });
    await hit({});
    await hit({ "x-forwarded-proto": "https" });
    server.close();
    expect(seen).toEqual(["-", "xfp"]);
  });
});

test.describe("what carries a credential", () => {
  const h = (extra: Record<string, string> = {}) => new Headers(extra);

  test("an API request with the session cookie or a token is guarded, without one it is not", () => {
    expect(isGuardedRequest("/api/family/join-code", h({ cookie: "tiedenwerk_session=s" }))).toBe(true);
    expect(isGuardedRequest("/api/family/join-code", h({ cookie: "kinboard_session=s" }))).toBe(true);
    expect(isGuardedRequest("/api/trivia", h({ authorization: "Bearer x" }))).toBe(true);
    expect(isGuardedRequest("/api/family/join-code", h())).toBe(false);
    // Another cookie, an empty session cookie, or a name that only ends like it, is not a session.
    expect(isGuardedRequest("/api/family/join-code", h({ cookie: "theme=dark; family-calendar-storage=%7B%7D" }))).toBe(false);
    expect(isGuardedRequest("/api/family/join-code", h({ cookie: "tiedenwerk_session=" }))).toBe(false);
    expect(isGuardedRequest("/api/family/join-code", h({ cookie: "x_tiedenwerk_session=s" }))).toBe(false);
  });

  test("the paths a device uses to learn it needs https stay open, cookie or not", () => {
    for (const p of ["/api/health", "/api/setup/status", "/api/version-check", "/api/desktop/identity", "/api/health/"]) {
      expect(isGuardedRequest(p, h({ cookie: "tiedenwerk_session=s" })), p).toBe(false);
    }
  });

  test("pages are left alone even with the cookie; the database proxy never is", () => {
    expect(isGuardedRequest("/calendar", h({ cookie: "tiedenwerk_session=s" }))).toBe(false);
    expect(isGuardedRequest("/settings", h({ cookie: "tiedenwerk_session=s" }))).toBe(false);
    expect(isGuardedRequest("/rest/v1/events", h())).toBe(true);
    expect(isGuardedRequest("/rest/v1", h())).toBe(true);
    expect(isGuardedRequest("/restaurant", h())).toBe(false);
  });

  test("a phone signed in at home, outside over plain http: refused, but still told why", async () => {
    const wan = (path: string, method = "GET") => withEnv(NO_OVERRIDES, () =>
      proxy(new NextRequest(`http://kb.example.com${path}`, { method, headers: headers(WAN, { cookie: "tiedenwerk_session=s" }) })));
    expect((await wan("/api/session/token")).status).toBe(403);
    expect((await wan("/api/settings")).status).toBe(403);
    expect((await wan("/api/setup/status")).status).not.toBe(403);
    expect((await wan("/api/health")).status).not.toBe(403);
    expect((await wan("/settings")).status).not.toBe(403);
    // At home over http, the same requests go through.
    const lan = await withEnv(NO_OVERRIDES, () =>
      proxy(new NextRequest("http://kb.example.com/api/session/token", { headers: headers("192.168.1.20", { cookie: "tiedenwerk_session=s" }) })));
    expect(lan.status).not.toBe(403);
  });

  test("a route outside the proxy that asks insecureTransportRefusal gets the same answer", () => {
    withEnv(NO_OVERRIDES, () => {
      const req = (extra: Record<string, string>) => ({ headers: headers(WAN, extra), pathname: "/api/family/join-code" });
      expect(insecureTransportRefusal(req({ cookie: "tiedenwerk_session=s" }))?.status).toBe(403);
      expect(insecureTransportRefusal(req({}))).toBeNull();
    });
  });
});
