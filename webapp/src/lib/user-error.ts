/**
 * What a failed request tells the person, as a catalogue key.
 *
 * The routes answer `{ error: "…" }` in English, written for the log, and a
 * few pages put that text (or `HTTP 500`, or a fallback like "Discovery
 * failed") straight on screen: a German household read "Authentication
 * failed — check the username and password" in the middle of a German form.
 * The rule here is that the error's own text never reaches the screen. A
 * page names the reasons it knows a sentence for, by the stable `reason` a
 * route gives or by HTTP status, and everything else falls back to that
 * page's translated generic message. The text itself still goes to the
 * console for whoever is debugging.
 */

/** A failed request to our own API: the English text for the log, plus what a page can branch on. */
export class RequestError extends Error {
  readonly status?: number;
  readonly reason?: string;

  constructor(message: string, options: { status?: number; reason?: string } = {}) {
    super(message);
    this.name = "RequestError";
    this.status = options.status;
    this.reason = options.reason;
  }
}

/** The RequestError a non-ok response stands for, reading `{ error, reason }` from its body when there is one. */
export async function requestErrorFrom(response: Response, fallback = `HTTP ${response.status}`): Promise<RequestError> {
  const body = (await response.json().catch(() => ({}))) as { error?: unknown; reason?: unknown };
  return new RequestError(typeof body.error === "string" && body.error ? body.error : fallback, {
    status: response.status,
    reason: typeof body.reason === "string" ? body.reason : undefined,
  });
}

export interface ErrorKeys {
  /** By the `reason` the route named. Checked first. */
  reasons?: Record<string, string>;
  /** By HTTP status. */
  statuses?: Record<number, string>;
  /** Everything else, the network failing included. */
  fallback: string;
}

/** The catalogue key for `err`: its reason's, else its status's, else the fallback. Never the error's own text. */
export function errorMessageKey(err: unknown, keys: ErrorKeys): string {
  if (err instanceof RequestError) {
    if (err.reason && keys.reasons?.[err.reason]) return keys.reasons[err.reason];
    if (err.status !== undefined && keys.statuses?.[err.status]) return keys.statuses[err.status];
  }
  return keys.fallback;
}
