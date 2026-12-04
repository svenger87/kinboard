/**
 * The check in front of every scheduled-job route (/api/cron/*) and the other
 * routes gated on the same shared secret: `Authorization: Bearer
 * <CRON_SECRET>`, as /app/cron-call.sh and the internal scheduler
 * (lib/schedule/start.ts) send it.
 *
 * One copy instead of one per route, so the rules below hold everywhere:
 *
 * - **Fails closed.** No CRON_SECRET in this process's environment refuses
 *   every call with 500, never lets one through.
 * - **Constant time.** The header is compared with `tokensMatch`, which
 *   hashes both sides first, so neither the content nor the length of the
 *   secret shows in the response time.
 * - **Wrong secrets are counted** in the per-address failed sign-in limit the
 *   Integration API and the MCP endpoint share (lib/auth-failure-limit.ts),
 *   with that limit's rules: a missing header costs nothing, and a request
 *   with no known client address is neither counted nor refused. An address
 *   over the limit gets 429 for a wrong secret instead of 401.
 * - **The right secret is never refused.** It is compared before the limit is
 *   consulted (the comparison is cheap; there is no lookup to save), so a
 *   flood of wrong guesses from the scheduler's own address cannot hold up a
 *   job.
 */
import { createHash } from "node:crypto";
import type { NextResponse } from "next/server";
import { apiError, type ApiErrorBody } from "@/lib/api-error";
import { tokensMatch } from "@/lib/api-keys";
import { authFailuresExceeded, recordAuthFailure } from "@/lib/auth-failure-limit";

type CronRequest = Parameters<typeof authFailuresExceeded>[0];

/**
 * Null when the request carries the cron secret; otherwise the response to
 * return as it is:
 *
 *   const denied = await requireCronAuth(request);
 *   if (denied) return denied;
 */
export async function requireCronAuth(
  request: CronRequest,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NextResponse<ApiErrorBody> | null> {
  const secret = env.CRON_SECRET;
  if (!secret) {
    console.error("[cron-auth] CRON_SECRET is not configured; refusing the call");
    return apiError("Server misconfigured", "internal_error");
  }

  const presented = request.headers.get("authorization");
  if (!presented) return apiError("Unauthorized", "not_authenticated");

  if (tokensMatch(presented, `Bearer ${secret}`)) return null;

  // A hash of the header, never the header: the limiter keeps it in memory.
  const hash = createHash("sha256").update(`cron:${presented}`).digest("hex");
  const failures = authFailuresExceeded(request, hash);
  if (failures.limited) {
    return apiError("too many failed sign-in attempts — try again later", "rate_limited", {
      headers: { "retry-after": String(failures.retryAfterSeconds) },
    });
  }
  recordAuthFailure(request, hash);
  return apiError("Unauthorized", "not_authenticated");
}
