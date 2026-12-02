import { hitAnonymousLimit, knownClientIp, peekAnonymousLimit } from "@/lib/rate-limit";

/**
 * A limit on failed bearer-token sign-ins, per client address, shared by the
 * Integration API and the MCP endpoint.
 *
 * The Integration API's own budget is counted per token and only after the
 * token was accepted, so a stranger can never spend a household's budget.
 * That left requests with made-up tokens uncounted, and each still cost a
 * database lookup. This counts them.
 *
 * Only an unknown token counts: no row for its hash. A missing header costs
 * nothing (and is how an MCP client discovers where to sign in), and a real
 * token that is revoked, expired or lacks a scope is a misconfigured client,
 * not someone guessing. A success is never counted.
 *
 * Three things keep it from ever locking out a working client:
 *
 * - **No known address, no limit.** Without a real client address (no
 *   forwarding header, or one that is not an IP address) every caller would
 *   share one bucket, and one stranger could fill it for the whole
 *   household. Such requests are neither counted nor refused.
 * - **A token seen to be valid is never refused by this limit.** The address
 *   can be forged (until trusted-proxy handling exists), so a flood claiming
 *   Home Assistant's address must not lock Home Assistant out. Hashes that
 *   recently resolved to a live token are remembered for a short while and
 *   skip the check. They only skip the check: the lookup and its revocation
 *   and expiry rules still run on every request, so revoking a token takes
 *   effect at once.
 * - **In-process requests are exempt** (see `markInProcessRequest`).
 */
export const AUTH_FAILURE_LIMIT = 30;
export const AUTH_FAILURE_WINDOW_MS = 60_000;

type HasHeaders = Parameters<typeof knownClientIp>[0];

const key = (ip: string) => `auth-fail:${ip}`;

/**
 * Requests the server builds itself (an MCP tool calling an Integration API
 * route in-process) carry no client address. They already passed the MCP
 * sign-in, so they skip the check. A WeakSet of objects, not a header:
 * nothing a client sends can put a request in it.
 */
const inProcess = new WeakSet<object>();

export function markInProcessRequest(request: object): void {
  inProcess.add(request);
}

/**
 * Token hashes that recently resolved to a live token, least recently seen
 * first. Bounded in size and age; a hash, never a token.
 */
export const RECENT_VALID_CAPACITY = 2048;
export const RECENT_VALID_TTL_MS = 15 * 60_000;
const recentValid = new Map<string, number>();

/** Remember that this hash belonged to a live (not revoked, not expired) token. */
export function rememberValidToken(hash: string): void {
  recentValid.delete(hash);
  recentValid.set(hash, Date.now() + RECENT_VALID_TTL_MS);
  while (recentValid.size > RECENT_VALID_CAPACITY) {
    const oldest = recentValid.keys().next().value;
    if (oldest === undefined) break;
    recentValid.delete(oldest);
  }
}

/** Forget a hash whose token turned out revoked or expired. */
export function forgetValidToken(hash: string): void {
  recentValid.delete(hash);
}

function recentlyValid(hash: string): boolean {
  const until = recentValid.get(hash);
  if (until === undefined) return false;
  if (until <= Date.now()) {
    recentValid.delete(hash);
    return false;
  }
  return true;
}

/**
 * Whether to refuse this request before looking its token up: the address is
 * over the limit and the token is not one recently seen to be valid. Counts
 * nothing.
 */
export function authFailuresExceeded(request: HasHeaders, tokenHash: string): { limited: boolean; retryAfterSeconds: number } {
  const open = { limited: false, retryAfterSeconds: 0 };
  if (inProcess.has(request)) return open;
  const ip = knownClientIp(request);
  if (!ip) return open;
  const { limited, retryAfterMs } = peekAnonymousLimit(key(ip), AUTH_FAILURE_LIMIT, AUTH_FAILURE_WINDOW_MS);
  if (!limited || recentlyValid(tokenHash)) return open;
  // At least 1: a Retry-After of 0 invites the immediate retry being throttled.
  return { limited: true, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
}

/** Count one unknown token from this address. */
export function recordAuthFailure(request: HasHeaders, tokenHash: string): void {
  recentValid.delete(tokenHash);
  if (inProcess.has(request)) return;
  const ip = knownClientIp(request);
  if (!ip) return;
  hitAnonymousLimit(key(ip), AUTH_FAILURE_LIMIT, AUTH_FAILURE_WINDOW_MS);
}
