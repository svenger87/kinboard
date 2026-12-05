import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { PEER_HEADER, peerStamp } from "../src/lib/client-ip";
import { proxy } from "../src/proxy";
import { requireSession } from "../src/lib/require-session";
import { CROSS_ORIGIN, crossOriginRefusal } from "../src/lib/request-origin";
import { POST as restoreArchive } from "../src/app/api/import/archive/route";
import { readFileSync } from "fs";
import { join } from "path";

/**
 * A state-changing request carrying the session cookie must come from a
 * Tiedenwerk page (lib/request-origin.ts). The cookie is SameSite=Lax, which a
 * page on another port of the same host does not count as another site.
 */

const HOME = "192.168.1.10:3000";
const COOKIE = "tiedenwerk_session=s";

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

const ENV = { SITE_URL: undefined, TIEDENWERK_TRUSTED_PROXIES: undefined, TIEDENWERK_ALLOW_INSECURE_WAN: undefined };

/** A request as the server sees it, from a LAN peer unless `peer` says otherwise. */
function req(
  path: string,
  init: { method?: string; headers?: Record<string, string>; url?: string; peer?: string } = {},
): NextRequest {
  const h = new Headers(init.headers ?? {});
  h.set(PEER_HEADER, peerStamp(init.peer ?? "192.168.1.20", false));
  return new NextRequest(`${init.url ?? `http://${HOME}`}${path}`, { method: init.method ?? "POST", headers: h });
}

async function viaProxy(r: NextRequest, env: Record<string, string | undefined> = {}): Promise<number> {
  const res = await withEnv({ ...ENV, ...env }, () => proxy(r));
  return res.status;
}

test.describe("state-changing requests on the session cookie", () => {
  test("from Tiedenwerk's own page: allowed", async () => {
    // A browser marks it same-origin; older ones send only Origin.
    expect(await viaProxy(req("/api/messages", { headers: { cookie: COOKIE, "sec-fetch-site": "same-origin", origin: `http://${HOME}` } }))).not.toBe(403);
    expect(await viaProxy(req("/api/messages", { headers: { cookie: COOKIE, origin: `http://${HOME}` } }))).not.toBe(403);
  });

  test("from another web interface on the same host, another port: refused", async () => {
    const tries: Record<string, string>[] = [
      { cookie: COOKIE, "sec-fetch-site": "same-site", origin: "http://192.168.1.10:8080" },
      { cookie: COOKIE, origin: "http://192.168.1.10:8080" }, // a browser without Sec-Fetch-Site
      { cookie: COOKIE, "sec-fetch-site": "same-site", "content-type": "text/plain" }, // and no Origin
      { cookie: COOKIE, "sec-fetch-site": "cross-site", origin: "https://evil.example" },
      { cookie: COOKIE, origin: "null" },
    ];
    for (const headers of tries) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const res = await withEnv(ENV, () => proxy(req("/api/family/join-code", { method, headers })));
        expect(res.status, `${method} ${JSON.stringify(headers)}`).toBe(403);
        expect((await res.json()).error).toBe(CROSS_ORIGIN);
      }
    }
    // The database proxy too.
    expect(await viaProxy(req("/rest/v1/events", { headers: { cookie: COOKIE, "sec-fetch-site": "same-site", origin: "http://192.168.1.10:8080" } }))).toBe(403);
  });

  test("reading is not affected: GET from anywhere goes on to the route's own checks", async () => {
    expect(await viaProxy(req("/api/messages", { method: "GET", headers: { cookie: COOKIE, "sec-fetch-site": "cross-site", origin: "https://evil.example" } }))).not.toBe(403);
  });

  test("without the cookie nothing is looked at: the Integration API, MCP and scheduled jobs use tokens", async () => {
    for (const path of ["/api/integration/v1/events", "/api/mcp", "/api/cron/sync-ics", "/api/oauth/token"]) {
      // A machine client: no Origin, no Sec-Fetch-Site.
      expect(await viaProxy(req(path, { headers: { authorization: "Bearer x" } })), path).not.toBe(403);
      // A browser-based MCP client on another origin, with its token, not the cookie.
      expect(await viaProxy(req(path, { headers: { authorization: "Bearer x", origin: "https://claude.ai", "sec-fetch-site": "cross-site" } })), path).not.toBe(403);
    }
  });

  test("no Origin and no Sec-Fetch-Site with the cookie: a program holding the cookie (the desktop app's own requests), allowed", async () => {
    expect(await viaProxy(req("/api/desktop/pin", { headers: { cookie: COOKIE } }))).not.toBe(403);
  });

  test("behind an https proxy, the forwarded name counts as this server", async () => {
    const proxied = (origin: string, extra: Record<string, string> = {}) => req("/api/messages", {
      peer: "172.18.0.2",
      url: "http://tiedenwerk:3000",
      headers: { cookie: COOKIE, host: "tiedenwerk:3000", "x-forwarded-host": "kb.example.com", "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.9", origin, ...extra },
    });
    expect(await viaProxy(proxied("https://kb.example.com"))).not.toBe(403);
    expect(await viaProxy(proxied("https://kb.example.com:8443"))).toBe(403);
  });

  test("a proxy that rewrites Host and forwards nothing: SITE_URL names the address", async () => {
    const rewritten = req("/api/messages", {
      peer: "127.0.0.1",
      url: "http://127.0.0.1:3000",
      headers: { cookie: COOKIE, host: "127.0.0.1:3000", origin: "https://kb.example.com" },
    });
    expect(await viaProxy(rewritten)).toBe(403);
    expect(await viaProxy(rewritten, { SITE_URL: "https://kb.example.com" })).not.toBe(403);
  });

  test("the Home Assistant panel and the desktop window show Tiedenwerk's own page: same origin", async () => {
    // Inside an iframe or a webview the page's own requests are same-origin;
    // the frame's parent does not change that.
    expect(await viaProxy(req("/api/messages", { headers: { cookie: COOKIE, "sec-fetch-site": "same-origin", origin: `http://${HOME}`, "sec-fetch-dest": "empty" } }))).not.toBe(403);
  });
});

test.describe("requireSession holds the same line for a route the proxy leaves out", () => {
  test("a cross-origin POST with the cookie is refused before the session is looked up", async () => {
    const r = req("/api/import/archive", { headers: { cookie: COOKIE, "sec-fetch-site": "same-site", origin: "http://192.168.1.10:8080" } });
    const auth = await withEnv(ENV, () => requireSession(r));
    expect(auth.ok).toBe(false);
    if (!auth.ok) {
      expect(auth.response.status).toBe(403);
      expect((await auth.response.json()).error).toBe(CROSS_ORIGIN);
    }
  });

  test("the pure check", () => {
    const h = (o: Record<string, string>) => new Headers(o);
    const base = { hasSessionCookie: true, fallbackOrigin: `http://${HOME}` };
    withEnv(ENV, () => {
      expect(crossOriginRefusal({ ...base, method: "POST", headers: h({ host: HOME, origin: `http://${HOME}` }) })).toBeNull();
      expect(crossOriginRefusal({ ...base, method: "POST", headers: h({ host: HOME, origin: "http://192.168.1.10:8123" }) })?.status).toBe(403);
      expect(crossOriginRefusal({ ...base, method: "POST", hasSessionCookie: false, headers: h({ origin: "http://192.168.1.10:8123" }) })).toBeNull();
      expect(crossOriginRefusal({ ...base, method: "GET", headers: h({ origin: "http://192.168.1.10:8123" }) })).toBeNull();
      expect(crossOriginRefusal({ ...base, method: "POST", headers: h({ "sec-fetch-site": "none" }) })).toBeNull();
    });
  });
});

test.describe("origins are compared whole: scheme, host and port", () => {
  const PROXY = "172.18.0.2";
  const WAN = "203.0.113.9";
  /** A cookie POST with only Origin (a browser without Sec-Fetch-Site), so the Origin comparison decides. */
  const check = (origin: string, headers: Record<string, string>, peer: string, env: Record<string, string | undefined> = {}, url = "http://kb.example.com") =>
    withEnv({ ...ENV, ...env }, () => crossOriginRefusal({
      method: "POST",
      headers: new Headers({ ...headers, origin, [PEER_HEADER]: peerStamp(peer, false) }),
      hasSessionCookie: true,
      fallbackOrigin: url,
    }));
  const behindTls = { host: "kb.example.com", "x-forwarded-proto": "https", "x-forwarded-for": WAN };

  test("an http page on the same name does not pass for an https site", () => {
    expect(check("https://kb.example.com", behindTls, PROXY)).toBeNull();
    expect(check("http://kb.example.com", behindTls, PROXY)?.status).toBe(403);
  });

  test("an explicit port is not the other scheme's default", () => {
    expect(check("https://kb.example.com:80", behindTls, PROXY)?.status).toBe(403);
    expect(check("http://kb.example.com:443", { host: "kb.example.com" }, "192.168.1.20")?.status).toBe(403);
    // A default port written out is the same origin, as the URL parser says.
    expect(check("https://kb.example.com:443", behindTls, PROXY)).toBeNull();
  });

  test("case and a trailing dot are normalised the way the URL parser does", () => {
    expect(check("https://KB.Example.COM", behindTls, PROXY)).toBeNull();
    expect(check("https://kb.example.com.", behindTls, PROXY)?.status).toBe(403);
    expect(check("http://kb.example.com.", { host: "kb.example.com." }, "192.168.1.20", {}, "http://kb.example.com.")).toBeNull();
  });

  test("Origin: null, opaque and unparsable origins are refused with a cookie", () => {
    for (const o of ["null", "file://", "tiedenwerk", "data:text/html,x", "http://"]) {
      expect(check(o, { host: "kb.example.com" }, "192.168.1.20"), o).not.toBeNull();
    }
  });

  test("a forwarded scheme or host from an untrusted peer is not believed", () => {
    const forged = { host: "kb.example.com", "x-forwarded-proto": "https", "x-forwarded-host": "kb.example.com" };
    expect(check("https://kb.example.com", forged, WAN)?.status).toBe(403);
    expect(check("http://kb.example.com", forged, WAN)).toBeNull();
    expect(check("https://evil.example", { host: "kb.example.com", "x-forwarded-host": "evil.example", "x-forwarded-proto": "https" }, WAN)?.status).toBe(403);
  });

  test("a household on plain http at home keeps working", () => {
    expect(check("http://192.168.1.10:3000", { host: "192.168.1.10:3000" }, "192.168.1.20", {}, "http://192.168.1.10:3000")).toBeNull();
    expect(check("http://tiedenwerk.local", { host: "tiedenwerk.local" }, "192.168.1.20", {}, "http://tiedenwerk.local")).toBeNull();
    expect(check("https://192.168.1.10:3000", { host: "192.168.1.10:3000" }, "192.168.1.20", {}, "http://192.168.1.10:3000")?.status).toBe(403);
  });

  test("the other scheme is accepted only when SITE_URL names it", () => {
    // A TLS proxy that forwards no scheme: the request looks like http here.
    const noProto = { host: "kb.example.com", "x-forwarded-for": WAN };
    expect(check("https://kb.example.com", noProto, PROXY)?.status).toBe(403);
    expect(check("https://kb.example.com", noProto, PROXY, { SITE_URL: "https://kb.example.com" })).toBeNull();
  });
});

test.describe("a route the proxy's matcher leaves out makes both of the proxy's checks itself", () => {
  const SRC = join(__dirname, "..", "src");
  const proxySource = readFileSync(join(SRC, "proxy.ts"), "utf8");

  // The matcher excludes API paths with a negative lookahead:
  // "/api/((?!import/archive$).*)". Every path named there skips proxy.ts
  // entirely, so its route has to refuse plain http from the internet and a
  // cookie-carrying request from another origin on its own.
  const excluded = [...proxySource.matchAll(/"\/api\/\(\(\?!([^)]+)\)\.\*\)"/g)]
    .flatMap((m) => m[1].split("|"))
    .map((p) => p.replace(/\$$/, ""));

  test("the matcher still names the routes it leaves out", () => {
    expect(excluded).toContain("import/archive");
  });

  for (const path of excluded) {
    test(`/api/${path} checks the transport and the origin`, () => {
      const route = readFileSync(join(SRC, "app", "api", ...path.split("/"), "route.ts"), "utf8");
      expect(route, "transport check").toMatch(/insecureTransportRefusal\(/);
      expect(route, "cross-origin check").toMatch(/crossOriginRefusal\(/);
    });
  }

  test("the archive restore refuses a cookie-carrying upload from another page, and before it touches the body", async () => {
    const request = new NextRequest("http://192.168.1.10:3000/api/import/archive", {
      method: "POST",
      headers: {
        host: "192.168.1.10:3000",
        origin: "http://192.168.1.10:8123",
        "sec-fetch-site": "same-site",
        cookie: "tiedenwerk_session=anything",
        "content-type": "application/zip",
      },
      body: "not an archive",
    });
    const response = await restoreArchive(request);
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe(CROSS_ORIGIN);

    // Refused first: in the handler the check stands before the rate limit,
    // the family count and anything that reads the upload.
    const route = readFileSync(join(SRC, "app", "api", "import", "archive", "route.ts"), "utf8");
    const handler = route.slice(route.indexOf("export async function POST"));
    const check = handler.indexOf("crossOriginRefusal(");
    expect(check).toBeGreaterThan(-1);
    for (const later of ["hitAnonymousLimit(", "countFamilies(", "request.body"]) {
      expect(handler.indexOf(later), later).toBeGreaterThan(check);
    }
  });
});
