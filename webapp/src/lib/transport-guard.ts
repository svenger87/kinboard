import type { NetworkInterfaceInfo } from "node:os";
import { isPublicAddress, peerNonce, resolveRequest } from "./client-ip";
import { siteSaysHttps } from "./oauth/origin";
import { LEGACY_SESSION_COOKIES, SESSION_COOKIE } from "./session-cookie";

/**
 * Sign-ins and access tokens are not taken over plain http from the internet.
 *
 * Over http, a join code, a PIN, a session cookie being minted or an access
 * token travels readable by anyone on the way. At home that is the household's
 * own network; from the internet it is not. So when a request arrived over
 * http (the scheme a trusted proxy forwarded, or the connection's own) and
 * the client is on a public address, these answer 403 `insecure_transport`
 * instead:
 *  - the sign-in and access-token endpoints below, whatever they carry, and
 *    the database proxy (/rest/v1, it carries the family's token);
 *  - any other API request that carries a credential: the session cookie or
 *    an Authorization header. That covers every route that answers with a
 *    secret (a join code, a token, a backup) or takes the settings PIN, and
 *    every one added later, without a list to keep up to date.
 * The home network (loopback, private ranges, CGNAT/Tailscale, link-local)
 * and anything over https are unaffected. So are pages and static files, and
 * the few API paths a device uses to find out it needs https or which server
 * it reached (PUBLIC_PATHS): /api/health (the updater's and the desktop
 * app's checks), /api/setup/status (the welcome screen and the settings
 * banner), /api/version-check, /api/desktop/identity.
 *
 * TIEDENWERK_ALLOW_INSECURE_WAN=true turns it off.
 *
 * An unknown client (no peer stamp, see lib/client-ip.ts) is let through:
 * that only happens for requests that arrive while a server is still
 * starting, and refusing the household's own screens then would be worse.
 */

export const INSECURE_TRANSPORT = "insecure_transport";

export const INSECURE_TRANSPORT_WIKI =
  "https://github.com/svenger87/tiedenwerk/wiki/Security-and-Threat-Model#exposing-tiedenwerk-to-the-internet";

export const INSECURE_TRANSPORT_MESSAGE =
  "This server only accepts sign-ins and access tokens over https when they come from the internet. " +
  `Use it from your home network, or see ${INSECURE_TRANSPORT_WIKI}`;

/** Access-token endpoints: every method. */
const TOKEN_PREFIXES = ["/api/integration", "/api/mcp"];
const TOKEN_PATHS = ["/api/oauth/token", "/api/oauth/register", "/api/oauth/authorize", "/api/oauth/consent"];

/** Sign-in and session-creating endpoints. */
const SIGN_IN_PATHS = [
  "/api/session/join",
  "/api/session/create",
  "/api/session/resume",
  "/api/session/recognize",
  "/api/pin",
  "/api/desktop/pin",
  "/api/setup/complete",
  "/api/setup/instance",
  "/api/setup/state",
  "/api/import",
  // Outside the proxy (it streams); checks this itself, the list says so.
  "/api/import/archive",
];

export function isGuardedPath(pathname: string): boolean {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (TOKEN_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))) return true;
  return TOKEN_PATHS.includes(path) || SIGN_IN_PATHS.includes(path);
}

/** Always guarded, like the paths above: the database proxy carries the family's token. */
const CREDENTIAL_PREFIXES = ["/rest/v1"];

/** API paths that stay reachable over http from anywhere, even with a cookie: they hold nothing secret. */
const PUBLIC_PATHS = ["/api/health", "/api/setup/status", "/api/version-check", "/api/desktop/identity"];

function carriesCredential(headers: { get(name: string): string | null }): boolean {
  if ((headers.get("authorization") ?? "").trim() !== "") return true;
  const names = new Set<string>([SESSION_COOKIE, ...LEGACY_SESSION_COOKIES]);
  for (const pair of (headers.get("cookie") ?? "").split(";")) {
    const eq = pair.indexOf("=");
    if (eq > 0 && names.has(pair.slice(0, eq).trim()) && pair.slice(eq + 1).trim() !== "") return true;
  }
  return false;
}

/**
 * Whether the guard applies to this request: a sign-in or token path, the
 * database proxy, or an API request carrying the session cookie or an
 * Authorization header (except PUBLIC_PATHS).
 */
export function isGuardedRequest(pathname: string, headers: { get(name: string): string | null }): boolean {
  if (isGuardedPath(pathname)) return true;
  const path = pathname.replace(/\/+$/, "") || "/";
  if (CREDENTIAL_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))) return true;
  if (!path.startsWith("/api/") || PUBLIC_PATHS.includes(path)) return false;
  return carriesCredential(headers);
}

type EnvLike = Record<string, string | undefined>;

export function insecureWanAllowed(env: EnvLike = process.env): boolean {
  return (env["TIEDENWERK_ALLOW_INSECURE_WAN"] ?? "").trim().toLowerCase() === "true";
}

/**
 * Whether this request came over plain http from a public address (whatever
 * the opt-out says). One allowance, the same publicOrigin makes
 * (lib/oauth/origin.ts): a trusted proxy that terminates TLS but sends no
 * X-Forwarded-Proto, for the host SITE_URL says is served over https.
 */
type Interfaces = NodeJS.Dict<NetworkInterfaceInfo[]>;

export function isInsecureWan(
  headers: { get(name: string): string | null },
  env: EnvLike = process.env,
  interfaces?: Interfaces,
): boolean {
  const r = resolveRequest(headers, env);
  if (r.client === null || r.proto === "https") return false;
  if (!isPublicAddress(r.client, interfaces)) return false;
  // Not for a Cloudflare edge: its X-Forwarded-Proto is the visitor's, and
  // its own connection is what counts (lib/client-ip.ts).
  if (r.peerTrusted && !r.cloudflareEdge && !r.forwardedProtoSent) {
    const host = (r.forwardedHost ?? headers.get("host") ?? "").toLowerCase();
    if (host && siteSaysHttps(env["SITE_URL"], host)) return false;
  }
  return true;
}

/** The refusal for a guarded request over http from the internet, or null to let it through. */
export function insecureTransportRefusal(
  request: { headers: { get(name: string): string | null }; pathname: string },
  env: EnvLike = process.env,
  interfaces?: Interfaces,
): { status: 403; body: { error: string; message: string } } | null {
  if (insecureWanAllowed(env) || !isGuardedRequest(request.pathname, request.headers)) return null;
  if (!isInsecureWan(request.headers, env, interfaces)) return null;
  return { status: 403, body: { error: INSECURE_TRANSPORT, message: INSECURE_TRANSPORT_MESSAGE } };
}

/**
 * The proxy's verdict, passed on to the route handlers, so a route showing
 * the banner and the proxy refusing a sign-in decide once, the same way. The
 * proxy writes it into this header, with this process's peer nonce so a
 * client can't write one, and /api/setup/status reads it back. (Next fills in
 * a missing X-Forwarded-Proto/-Host/-For: for the routes under `next start`,
 * already for the proxy under `next dev`. Whether the request itself carried
 * X-Forwarded-Proto is kept in the peer stamp, lib/client-ip.ts.)
 */
export const TRANSPORT_HEADER = "x-tiedenwerk-transport";

export function transportVerdictValue(insecure: boolean): string {
  return `${peerNonce()} ${insecure ? "insecure" : "secure"}`;
}

/** true: plain http from the internet; false: not; null: no verdict from this process's proxy. */
export function transportVerdict(headers: { get(name: string): string | null }): boolean | null {
  const [nonce, verdict] = (headers.get(TRANSPORT_HEADER) ?? "").split(" ");
  if (nonce !== peerNonce()) return null;
  if (verdict === "insecure") return true;
  if (verdict === "secure") return false;
  return null;
}
