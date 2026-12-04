/**
 * Why testing a calendar feed failed, as a stable word the settings and
 * first-run pages show a translated sentence for. The route still sends the
 * English text as `error`, for the log; `fetchIcsCalendar` and the platform's
 * fetch only ever throw text, so this reads it.
 */
export type IcsTestFailure =
  | "bad_url"
  | "denied"
  | "not_found"
  | "http"
  | "too_large"
  | "not_calendar"
  | "unreachable"
  | "unknown";

export function icsFailureReason(err: unknown): IcsTestFailure {
  const name = err instanceof Error ? err.name : "";
  const message = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? (err as Error & { cause?: { code?: unknown } }).cause : undefined;
  const causeCode = typeof cause?.code === "string" ? cause.code : "";

  if (/must be http\(s\) or webcal|Invalid URL|Failed to parse URL/i.test(message)) return "bad_url";
  const http = /HTTP (\d{3})/.exec(message);
  if (http) {
    const status = Number(http[1]);
    if (status === 401 || status === 403) return "denied";
    if (status === 404 || status === 410) return "not_found";
    return "http";
  }
  if (/too large/i.test(message)) return "too_large";
  if (/not an iCalendar document/i.test(message)) return "not_calendar";
  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|UND_ERR_)/.test(causeCode) ||
    /fetch failed|timeout|aborted|ENOTFOUND|EAI_AGAIN|getaddrinfo|ECONNREFUSED|certificate/i.test(message)
  ) {
    return "unreachable";
  }
  return "unknown";
}

const KEYS: Record<IcsTestFailure, string> = {
  bad_url: "badUrl",
  denied: "denied",
  not_found: "notFound",
  http: "http",
  too_large: "tooLarge",
  not_calendar: "notCalendar",
  unreachable: "unreachable",
  unknown: "unknown",
};

/**
 * The key under `settings.ics.testReasons` for a failed test, from the
 * `reason` the route sent. Anything it does not know, including no reason at
 * all (an older server, or the request itself failing), is "unknown".
 */
export function icsTestReasonKey(reason: unknown): string {
  return typeof reason === "string" && reason in KEYS ? KEYS[reason as IcsTestFailure] : KEYS.unknown;
}
