import { publicOrigin } from "./oauth/origin";
import { resolveRequest } from "./client-ip";

/**
 * A state-changing request that carries the session cookie must come from a
 * Tiedenwerk page, not from another site's page that the same browser has
 * open.
 *
 * The session cookie is SameSite=Lax. That keeps it off requests from other
 * sites, but "site" ignores the port: another web interface on the same host
 * (a router page, another self-hosted app on :8080) is the same site, so the
 * browser sends the cookie along with a request that page makes. And a route
 * reading `request.json()` parses a text/plain body too, which such a page can
 * send without asking the server first. So for every method other than GET,
 * HEAD and OPTIONS, with the cookie present:
 *
 *  - Sec-Fetch-Site `same-origin` or `none` (the browser says it came from
 *    this origin, or from the person themselves): allowed.
 *  - Otherwise an Origin header, when there is one, must be this server's own
 *    origin: the one the request reached (publicOrigin, which believes a
 *    trusted proxy's forwarded host and scheme), the Host it arrived with, or
 *    SITE_URL's. Compared by host and port, the scheme aside: a proxy that
 *    terminates TLS without saying so makes the scheme unreliable here, and
 *    what counts is that no other port's page gets through.
 *  - No Origin and no Sec-Fetch-Site at all: allowed. Every browser that
 *    would send the cookie on another page's request sends an Origin with it;
 *    a request with neither comes from a program holding the cookie itself
 *    (the desktop app's own requests do this), which needs no forging.
 *
 * Integration API, MCP and scheduled-job requests authenticate with a token
 * in Authorization, not the cookie, and are never looked at here.
 */

export const CROSS_ORIGIN = "cross_origin";

export const CROSS_ORIGIN_MESSAGE =
  "This request came from a page that is not part of this Tiedenwerk server. " +
  "If you opened Tiedenwerk at an address it does not recognise, set SITE_URL to that address.";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

type HeaderReader = { get(name: string): string | null };
type EnvLike = Record<string, string | undefined>;

/** host[:port], lower case, the scheme's default port dropped. Null when not a URL. */
function hostOf(origin: string): string | null {
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.host.toLowerCase();
  } catch {
    return null;
  }
}

function bareHost(host: string | null): string | null {
  if (!host) return null;
  const h = host.split(",")[0]!.trim().toLowerCase();
  return /:(?:80|443)$/.test(h) ? h.slice(0, h.lastIndexOf(":")) : h || null;
}

/** The host[:port]s this server answers as, for this request. */
export function ownHosts(headers: HeaderReader, fallbackOrigin: string, env: EnvLike = process.env): Set<string> {
  const hosts = new Set<string>();
  const add = (h: string | null) => {
    const b = bareHost(h);
    if (b) hosts.add(b);
  };
  add(hostOf(publicOrigin(headers as Headers, fallbackOrigin, env["SITE_URL"])));
  add(hostOf(fallbackOrigin));
  add(headers.get("host"));
  const { forwardedHost } = resolveRequest(headers, env);
  add(forwardedHost);
  if (env["SITE_URL"]) add(hostOf(env["SITE_URL"]));
  return hosts;
}

/** The refusal for a cookie-carrying, state-changing request from another origin, or null to let it through. */
export function crossOriginRefusal(
  request: { method: string; headers: HeaderReader; hasSessionCookie: boolean; fallbackOrigin: string },
  env: EnvLike = process.env,
): { status: 403; body: { error: string; message: string } } | null {
  if (SAFE_METHODS.has(request.method.toUpperCase()) || !request.hasSessionCookie) return null;
  const site = (request.headers.get("sec-fetch-site") ?? "").trim().toLowerCase();
  if (site === "same-origin" || site === "none") return null;
  const origin = request.headers.get("origin");
  if (origin === null || origin.trim() === "") {
    if (site === "") return null;
  } else {
    const host = bareHost(hostOf(origin.trim()));
    if (host && ownHosts(request.headers, request.fallbackOrigin, env).has(host)) return null;
  }
  return { status: 403, body: { error: CROSS_ORIGIN, message: CROSS_ORIGIN_MESSAGE } };
}
