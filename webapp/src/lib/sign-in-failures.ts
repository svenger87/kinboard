/**
 * What a failed PIN check or join attempt means, read off the response, so
 * the screen can say the right thing. Both used to say the code was wrong for
 * any failure at all: a rate limit, a server error, a network that dropped.
 */

/** The settings PIN prompt's four answers. */
export type PinCheck = "valid" | "wrong" | "rateLimited" | "unavailable";

/**
 * POST /api/pin `verify` answers 200 `{ valid }` for a right or wrong PIN,
 * 429 when too many tries were made, and anything else when it could not
 * check (no session, a database error). Only `valid: false` is a wrong PIN.
 */
export async function readPinCheck(response: Response): Promise<PinCheck> {
  if (response.status === 429) return "rateLimited";
  if (!response.ok) return "unavailable";
  const data = (await response.json().catch(() => null)) as { valid?: unknown } | null;
  if (!data || typeof data.valid !== "boolean") return "unavailable";
  return data.valid ? "valid" : "wrong";
}

/** Why joining failed: the code, too many tries, or the server. */
export type JoinFailure = "code" | "rateLimited" | "server";

/**
 * POST /api/session/join answers 401 for a code that is not a family's, 400
 * for a malformed request, 429 for too many tries, and 5xx when it could not
 * register the device.
 */
export function joinFailureFromStatus(status: number): JoinFailure {
  if (status === 429) return "rateLimited";
  if (status >= 500) return "server";
  return "code";
}

export class JoinFailedError extends Error {
  constructor(readonly reason: JoinFailure) {
    super(`join failed: ${reason}`);
    this.name = "JoinFailedError";
  }
}

/** The join page's message for a failure (keys in the `join` catalogue). */
export function joinFailureMessageKey(error: unknown): "joinError" | "joinRateLimited" | "joinServerError" {
  if (!(error instanceof JoinFailedError)) return "joinServerError";
  if (error.reason === "rateLimited") return "joinRateLimited";
  if (error.reason === "server") return "joinServerError";
  return "joinError";
}
