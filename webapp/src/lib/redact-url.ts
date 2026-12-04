/**
 * Camera addresses with their passwords taken out, for the server log.
 *
 * An RTSP camera's address normally carries its user name and password
 * (`rtsp://admin:secret@10.0.0.5/stream`), and the camera routes hand that
 * address to go2rtc. go2rtc quotes the source it failed on in its error
 * text, and a failed fetch quotes the URL it was calling — so both, logged
 * as they came, wrote camera passwords into the server log. Every log line
 * on the camera paths goes through `redactUrlCredentials` (for text) or
 * `redactForLog` (for an error or any other value).
 *
 * What is removed is the userinfo — everything between `://` and the last
 * `@` of the host part — in every form it reaches us in: as written
 * (`rtsp://u:p@h`, also behind `ffmpeg:`), with the slashes JSON-escaped
 * (`rtsp:\/\/u:p@h`), and percent-encoded once or twice, the way it sits in
 * a `src=` query value (`rtsp%3A%2F%2Fu%3Ap%40h`). The scheme and host stay,
 * so the line still says which camera it was about. When in doubt it takes
 * out too much: a log line missing a host is better than one with a password.
 */

const MARK = "***";

/** `scheme://userinfo@`, also with `\/` for `/`. The userinfo runs to the last `@` before a space, quote or path. */
const RAW = /([a-z][a-z0-9+.-]*:(?:\\?\/){2})[^\s"'<>`/\\]*@/gi;

/**
 * The same, percent-encoded once (`%3A%2F%2F … %40`) or twice
 * (`%253A%252F%252F … %2540`): the userinfo runs to the last encoded `@`
 * before an encoded `/`, `?` or `#`, an `&`, or a space or quote.
 */
const ENCODED = /(%(?:25)?3A%(?:25)?2F%(?:25)?2F)(?:(?!%(?:25)?(?:2F|3F|23))[^\s"'<>&/?#])*(%(?:25)?40)/gi;

export function redactUrlCredentials(text: string): string {
  return text.replace(RAW, `$1${MARK}@`).replace(ENCODED, `$1${MARK}$2`);
}

/**
 * A value as one log-safe string: an error with its message, stack and
 * causes; anything else as JSON (or its string form); each with the
 * credentials taken out of every URL in it.
 */
export function redactForLog(value: unknown): string {
  return redactUrlCredentials(describe(value, 0));
}

function describe(value: unknown, depth: number): string {
  if (value instanceof Error) {
    let out = value.stack ?? `${value.name}: ${value.message}`;
    if (!out.includes(value.message)) out = `${value.name}: ${value.message}\n${out}`;
    const cause = (value as { cause?: unknown }).cause;
    if (cause !== undefined && depth < 3) out += `\n[cause] ${describe(cause, depth + 1)}`;
    return out;
  }
  if (typeof value === "string") return value;
  try {
    const json = JSON.stringify(value);
    if (json !== undefined) return json;
  } catch {
    // circular or otherwise not JSON
  }
  return String(value);
}
