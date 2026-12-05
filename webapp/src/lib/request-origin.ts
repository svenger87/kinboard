import { publicOrigin } from "./oauth/origin";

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
 *    origin, compared whole (scheme, host and port, as the URL parser
 *    normalises them): the origin the request reached, with the scheme and
 *    host a trusted proxy forwarded and the connection's own otherwise
 *    (publicOrigin, lib/client-ip.ts; nothing forwarded by any other peer is
 *    believed), or the origin SITE_URL names. http never matches an https
 *    site, nor the other way round, unless SITE_URL says so. `Origin: null`
 *    and anything that does not parse as an http(s) origin are refused.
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

/** The serialised http(s) origin of `value`, as a browser writes it; null for `null`, opaque or unparsable values. */
export function originOf(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const u = new URL(value.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin === "null" ? null : u.origin;
  } catch {
    return null;
  }
}

/** The origins this server answers as, for this request. */
export function ownOrigins(headers: HeaderReader, fallbackOrigin: string, env: EnvLike = process.env): Set<string> {
  const origins = new Set<string>();
  const add = (o: string | null) => {
    if (o) origins.add(o);
  };
  add(originOf(publicOrigin(headers as Headers, fallbackOrigin, env["SITE_URL"])));
  add(originOf(env["SITE_URL"]));
  return origins;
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
    const o = originOf(origin);
    if (o && ownOrigins(request.headers, request.fallbackOrigin, env).has(o)) return null;
  }
  return { status: 403, body: { error: CROSS_ORIGIN, message: CROSS_ORIGIN_MESSAGE } };
}
