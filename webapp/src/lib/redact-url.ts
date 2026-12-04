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
 * The rule fails closed. A password typed into the address field as is may
 * hold any character — `/`, a quote, a backslash, a space, `@` — so where
 * the userinfo ends cannot be read from its characters. Instead, after every
 * `scheme://` (as written, also behind `ffmpeg:`; with the slashes
 * JSON-escaped, `rtsp:\/\/`; percent-encoded once or twice, the way it sits
 * in a `src=` value, `rtsp%3A%2F%2F`), everything up to the LAST `@` (or
 * `%40`, `%2540`) before the next address or the end of the line is
 * replaced by `***`. The scheme and what follows that `@` stay, so the line
 * still says which camera it was about. An address with no `@` whose host
 * part still looks like `user:password` (no numeric port) loses everything
 * up to the next space.
 *
 * What this knowingly over-redacts: an `@` later on the same line as an
 * address (an e-mail address, `pkg@1.2.3`) takes the text between the
 * address and that `@` with it. A line without an address is never touched.
 * A log line missing a host is better than one with a password.
 */

const MARK = "***";

/** `://` as written, JSON-escaped, or percent-encoded once or twice. */
const SEP = String.raw`(?::(?:\\?\/){2}|%(?:25)?3A%(?:25)?2F%(?:25)?2F)`;
const MARKER = new RegExp(String.raw`[a-z][a-z0-9+.-]*${SEP}`, "gi");
/** `@`, also percent-encoded once or twice. */
const AT = /@|%(?:25)?40/gi;
/** A `scheme:` chain right before a marker (`ffmpeg:` in `ffmpeg:rtsp://`). */
const PREFIX_CHAIN = /(?:[a-z][a-z0-9+.-]*(?::|%(?:25)?3A))+$/i;
/** What may stand right before an address that starts a new one. */
const BOUNDARY_BEFORE = /(?:^|[\s"'`=(\[<>,;|]|%(?:25)?(?:22|27|3D|20|28|2C|3B))$/i;
/** The end of an authority: a path, query or fragment, as written or encoded. */
const AUTHORITY_END = /[/\\?#\s]|%(?:25)?(?:2F|3F|23|5C)/i;

interface Marker {
  /** Where the scheme starts. */
  start: number;
  /** Just after `://` (or its encoded form). */
  after: number;
  /** Starts a new address rather than sitting inside the previous one. */
  boundary: boolean;
}

function markers(line: string): Marker[] {
  const out: Marker[] = [];
  for (const m of line.matchAll(MARKER)) {
    const start = m.index!;
    const before = line.slice(0, start).replace(PREFIX_CHAIN, "");
    out.push({ start, after: start + m[0].length, boundary: BOUNDARY_BEFORE.test(before) });
  }
  return out;
}

/** True when an authority without `@` still reads like `user:password`. */
function looksLikeUserinfo(authority: string): boolean {
  const host = authority.replace(/^(?:\[[^\]]*\]|%(?:25)?5B.*?%(?:25)?5D)/i, "");
  const colon = host.match(/:|%(?:25)?3A/i);
  if (!colon) return false;
  const port = host.slice(colon.index! + colon[0].length);
  return !/^\d*$/.test(port);
}

function redactLine(line: string): string {
  const found = markers(line);
  if (found.length === 0) return line;

  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < found.length; i++) {
    const m = found[i];
    // This address runs to the next one that starts a new token, or the end
    // of the line; an address-looking piece inside a password does not end it.
    const next = found.slice(i + 1).find((n) => n.boundary);
    const end = next ? next.start : line.length;
    const segment = line.slice(m.after, end);

    let lastAt = -1;
    for (const a of segment.matchAll(AT)) lastAt = a.index!;
    if (lastAt >= 0) {
      ranges.push([m.after, m.after + lastAt]);
      continue;
    }
    const authorityEnd = segment.search(AUTHORITY_END);
    const authority = authorityEnd < 0 ? segment : segment.slice(0, authorityEnd);
    if (looksLikeUserinfo(authority)) {
      // Can't tell where it ends: drop the rest of the token.
      const space = segment.search(/\s/);
      ranges.push([m.after, space < 0 ? end : m.after + space]);
    }
  }
  if (ranges.length === 0) return line;

  ranges.sort((a, b) => a[0] - b[0]);
  let out = "";
  let at = 0;
  for (const [from, to] of ranges) {
    if (to <= at) continue;
    const s = Math.max(from, at);
    out += line.slice(at, s) + (s === from ? MARK : "");
    at = to;
  }
  return out + line.slice(at);
}

export function redactUrlCredentials(text: string): string {
  return text
    .split(/(\r?\n)/)
    .map((part, i) => (i % 2 === 1 ? part : redactLine(part)))
    .join("");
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
