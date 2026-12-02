import { clientIp, hitAnonymousLimit, peekAnonymousLimit } from "@/lib/rate-limit";

/**
 * A limit on failed bearer-token sign-ins, per client address, shared by the
 * Integration API and the MCP endpoint.
 *
 * The Integration API's own budget is counted per token and only after the
 * token was accepted, so a stranger can never spend a household's budget.
 * That left requests with made-up tokens uncounted, and each still cost a
 * hash and a database lookup. This counts them.
 *
 * Only an unknown token counts: no row for its hash. A missing header costs
 * nothing (and is how an MCP client discovers where to sign in), and a real
 * token that is revoked, expired or lacks a scope is a misconfigured client,
 * not someone guessing. A success is never counted, and the check before the
 * lookup only reads the bucket, so a working client is never slowed.
 *
 * The address comes from `clientIp`, with the trust it has today; behind a
 * proxy that passes on a forged X-Forwarded-For this limits less, never more.
 */
export const AUTH_FAILURE_LIMIT = 30;
export const AUTH_FAILURE_WINDOW_MS = 60_000;

type HasHeaders = Parameters<typeof clientIp>[0];

const key = (request: HasHeaders) => `auth-fail:${clientIp(request)}`;

/**
 * Requests the server builds itself (an MCP tool calling an Integration API
 * route in-process) carry no client address, so they would all share the
 * `unknown` bucket. They already passed the MCP sign-in, so they skip the
 * check. A WeakSet of objects, not a header: nothing a client sends can put a
 * request in it.
 */
const inProcess = new WeakSet<object>();

export function markInProcessRequest(request: object): void {
  inProcess.add(request);
}

/** Whether this address has had too many unknown tokens lately. Counts nothing. */
export function authFailuresExceeded(request: HasHeaders): { limited: boolean; retryAfterSeconds: number } {
  if (inProcess.has(request)) return { limited: false, retryAfterSeconds: 0 };
  const { limited, retryAfterMs } = peekAnonymousLimit(key(request), AUTH_FAILURE_LIMIT, AUTH_FAILURE_WINDOW_MS);
  // At least 1: a Retry-After of 0 invites the immediate retry being throttled.
  return { limited, retryAfterSeconds: limited ? Math.max(1, Math.ceil(retryAfterMs / 1000)) : 0 };
}

/** Count one unknown token from this address. */
export function recordAuthFailure(request: HasHeaders): void {
  if (inProcess.has(request)) return;
  hitAnonymousLimit(key(request), AUTH_FAILURE_LIMIT, AUTH_FAILURE_WINDOW_MS);
}
