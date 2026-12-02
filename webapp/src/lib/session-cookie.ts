/**
 * The session cookie's name and attributes, with nothing else imported, so
 * the proxy (src/proxy.ts) can use them without pulling in the database
 * client. lib/session.ts re-exports what the routes need.
 *
 * The cookie was called `kinboard_session` before the rename. A wall screen
 * that updates still holds that one, for up to a year, and must stay signed
 * in without anyone touching it. So until 2.0:
 *  - every reader takes the new name first and the old one second
 *    (sessionTokenFrom), and
 *  - the proxy answers any request that still carries the old cookie with
 *    the same token under the new name, and expires the old one
 *    (carryLegacySessionCookie). After one request the browser holds only
 *    the new cookie.
 */

import { resolveRequest } from "./client-ip";

export const SESSION_COOKIE = "tiedenwerk_session";

/** Names the session cookie had before. Until 2.0. */
export const LEGACY_SESSION_COOKIES = ["kinboard_session"] as const;

/**
 * A year. The kitchen kiosk is the constraint — it is a wall display that
 * nobody logs into, so anything shorter turns into a support call. Revocation
 * covers the case a long life is otherwise uncomfortable about.
 */
export const SESSION_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

/** The Set-Cookie attributes. Exported so the proxy and the routes can't drift. */
export function sessionCookieOptions(secure: boolean) {
  return {
    httpOnly: true,
    // The old cookie had neither of these: JS could read it, and it would go
    // out over plain http.
    secure,
    sameSite: "lax" as const,
    path: "/",
    maxAge: SESSION_MAX_AGE_SECONDS,
  };
}

/**
 * Secure whenever the request arrived over TLS: the connection's own, or the
 * scheme a trusted proxy forwarded (lib/client-ip.ts). A forwarded scheme
 * from anyone else is ignored. When the connection is unknown (no peer
 * stamp), Next's own idea of the scheme.
 */
export function requestIsSecure(request: { headers: Headers; nextUrl: { protocol: string } }): boolean {
  const { proto } = resolveRequest(request.headers);
  return proto === null ? request.nextUrl.protocol === "https:" : proto === "https";
}

type CookieReader = { get(name: string): { value: string } | undefined };

/** The session token a request carries: the new cookie, else an old one (until 2.0). */
export function sessionTokenFrom(cookies: CookieReader): string | undefined {
  const current = cookies.get(SESSION_COOKIE)?.value;
  if (current) return current;
  for (const name of LEGACY_SESSION_COOKIES) {
    const old = cookies.get(name)?.value;
    if (old) return old;
  }
  return undefined;
}

/** Whether a request carries a session cookie under either name. */
export function hasSessionCookie(cookies: CookieReader): boolean {
  return sessionTokenFrom(cookies) !== undefined;
}

type CookieWriter = {
  set(name: string, value: string, options: ReturnType<typeof sessionCookieOptions>): unknown;
  delete(options: { name: string; path: string }): unknown;
};

type CookieRequest = { cookies: CookieReader; headers: Headers; nextUrl: { protocol: string } };

/**
 * The routes that mint a session (join, create, resume) set its cookie
 * through here: under the new name, and any old-named one expired, so a
 * device that signs in again doesn't keep a stale token under the old name.
 */
export function setSessionCookie(request: CookieRequest, responseCookies: CookieWriter, token: string): void {
  responseCookies.set(SESSION_COOKIE, token, sessionCookieOptions(requestIsSecure(request)));
  for (const name of LEGACY_SESSION_COOKIES) {
    if (request.cookies.get(name)) responseCookies.delete({ name, path: "/" });
  }
}

/** The routes that set the session cookie themselves (setSessionCookie). */
export const SESSION_MINTING_PATHS = ["/api/session/join", "/api/session/create", "/api/session/resume"] as const;

/**
 * For the proxy: a request that still carries an old-named session cookie
 * and no new one gets the same token back under the new name, with the
 * attributes the session routes set, and the old one expired. Returns
 * whether it did anything.
 *
 * Not on the routes that mint a session (SESSION_MINTING_PATHS): they set a
 * fresh token themselves, and a stale one set here as well could land after
 * it; if such a request fails, the old cookie must still be there. Until 2.0.
 */
export function carryLegacySessionCookie(
  request: CookieRequest & { nextUrl: { protocol: string; pathname: string } },
  responseCookies: CookieWriter,
): boolean {
  if ((SESSION_MINTING_PATHS as readonly string[]).includes(request.nextUrl.pathname.replace(/\/+$/, ""))) return false;
  const legacy = LEGACY_SESSION_COOKIES.filter((name) => request.cookies.get(name)?.value);
  if (legacy.length === 0) return false;
  if (!request.cookies.get(SESSION_COOKIE)?.value) {
    setSessionCookie(request, responseCookies, sessionTokenFrom(request.cookies)!);
  } else {
    for (const name of legacy) responseCookies.delete({ name, path: "/" });
  }
  return true;
}
