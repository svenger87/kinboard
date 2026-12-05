// Outbound ICS generator (Milestone C Task 2). Hand-rolled — node-ical
// (already a dependency) is parse-only, no serializer. RFC 5545:
// CRLF line endings, 75-octet line folding, and escaping for
// backslash/semicolon/comma/newline in TEXT values.

import { allDayDays, exclusiveEndDate } from "@/lib/all-day";

export interface ExportEvent {
  id: string;
  title: string;
  description: string | null;
  location: string | null;
  start_at: string;
  end_at: string;
  all_day: boolean;
  /** An all-day event's first and last day, inclusive (#733). */
  starts_on?: string | null;
  ends_on?: string | null;
}

const CRLF = "\r\n";

const compactDate = (day: string) => day.replaceAll("-", "");
const MAX_OCTETS = 75;

function icsEscape(s: string): string {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

// Recovers the wall-clock calendar day (in `timeZone`) for an ISO instant,
// as { y, m, d } (m is 1-indexed, matching Date.UTC's month+1 convention
// used by callers). All-day events store LOCAL midnight/23:59:59.999
// converted to UTC (see calendar/page.tsx handleAddEvent: startOfDay /
// endOfDay then toISOString) — extracting the UTC day directly shifts the
// date by the household's UTC offset. Intl with an explicit timeZone
// recovers the correct local day regardless of server TZ.
function localDayParts(iso: string, timeZone: string): { y: number; m: number; d: number } {
  const formatted = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
  const [y, m, d] = formatted.split("-").map(Number);
  return { y, m, d };
}

// allDay → YYYYMMDD (used with VALUE=DATE) in the household timeZone,
// else UTC YYYYMMDDTHHMMSSZ (timed events are unambiguous instants and
// keep their current UTC serialization).
function icsDate(iso: string, allDay: boolean, timeZone: string): string {
  const d = new Date(iso);
  if (allDay) {
    const { y, m, d: day } = localDayParts(iso, timeZone);
    return `${y}${pad(m)}${pad(day)}`;
  }
  const y = d.getUTCFullYear();
  const mo = pad(d.getUTCMonth() + 1);
  const da = pad(d.getUTCDate());
  const h = pad(d.getUTCHours());
  const mi = pad(d.getUTCMinutes());
  const se = pad(d.getUTCSeconds());
  return `${y}${mo}${da}T${h}${mi}${se}Z`;
}

// Local day of `iso` (in `timeZone`) plus one day, as YYYYMMDD.
// Date.UTC normalizes day-of-month overflow (e.g. day 31 in a 30-day
// month) into the correct next month/year, so this is safe across
// month/year boundaries without manual carry logic.
function localDayPlusOne(iso: string, timeZone: string): string {
  const { y, m, d } = localDayParts(iso, timeZone);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return `${next.getUTCFullYear()}${pad(next.getUTCMonth() + 1)}${pad(next.getUTCDate())}`;
}

// True when `iso`'s wall-clock time, read in `timeZone`, is exactly local
// midnight (00:00:00.000). Milliseconds are timezone-invariant (only the
// date/hour/minute/second components shift across zones), so checking the
// Date's own ms field is safe to combine with the localized H:M:S check.
// Used to distinguish the three all_day `end_at` storage conventions in
// buildIcsCalendar below — only the raw-exclusive-DTEND convention ever
// lands on local midnight; both inclusive conventions land on 23:59:59.999
// local or on 12:00:00.000 UTC (which is local midnight only in the
// unusual case of a household exactly UTC+/-12).
function isLocalMidnight(iso: string, timeZone: string): boolean {
  const d = new Date(iso);
  if (d.getUTCMilliseconds() !== 0) return false;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value;
  return get("hour") === "00" && get("minute") === "00" && get("second") === "00";
}

/**
 * An all-day event's first day as `YYYY-MM-DD`, read in the family's zone —
 * the DTSTART buildVEventLines writes, for providers that take dashed dates
 * (Google, /api/google/events).
 */
export function allDayStartDate(startAt: string, timeZone: string): string {
  const { y, m, d } = localDayParts(startAt, timeZone);
  return `${y}-${pad(m)}-${pad(d)}`;
}

/**
 * An all-day event's exclusive end as `YYYY-MM-DD` — the DTEND
 * buildVEventLines writes, with the same three storage conventions.
 */
export function allDayEndExclusiveDate(endAt: string, timeZone: string): string {
  const compact = isLocalMidnight(endAt, timeZone)
    ? icsDate(endAt, true, timeZone)
    : localDayPlusOne(endAt, timeZone);
  return `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;
}

// RFC 5545 §3.1: fold at 75 octets (of the UTF-8 encoding, not chars) by
// inserting CRLF + a single leading space before the continuation. The
// leading space itself counts against the 75-octet budget of the
// continuation line, so continuation chunks get a 74-octet content budget.
// Iterates by Unicode code point (not UTF-16 code unit) so a surrogate
// pair is never split across a fold boundary.
function foldLine(line: string): string {
  if (Buffer.byteLength(line, "utf8") <= MAX_OCTETS) return line;

  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  let limit = MAX_OCTETS;

  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (currentBytes + chBytes > limit) {
      chunks.push(current);
      current = "";
      currentBytes = 0;
      limit = MAX_OCTETS - 1;
    }
    current += ch;
    currentBytes += chBytes;
  }
  if (current) chunks.push(current);

  return chunks.join(CRLF + " ");
}

/**
 * The lines of a single VEVENT, BEGIN/END inclusive.
 *
 * Split out of `buildIcsCalendar` so the CalDAV writer
 * (lib/caldav-serialize.ts) emits byte-identical VEVENTs — CalDAV PUTs
 * one calendar object per event rather than one document per calendar,
 * but the DTSTART/DTEND conventions below are subtle enough (see the
 * all-day comment) that a second implementation would drift.
 *
 * `uid` is the full UID value, unescaped by the caller's choice: the
 * outbound feed uses `<row id>@kinboard`, CalDAV reuses whatever UID the
 * server already knows the resource by.
 */
export function buildVEventLines(
  event: ExportEvent,
  uid: string,
  dtstamp: string,
  timeZone: string
): string[] {
  const lines: string[] = [];
  lines.push("BEGIN:VEVENT");
  lines.push(`UID:${uid}`);
  lines.push(`DTSTAMP:${dtstamp}`);

  const days = event.all_day && event.starts_on && event.ends_on
    ? allDayDays(event, timeZone)
    : null;
  if (days) {
    // The event's own dates (#733): DTEND is iCalendar's exclusive end.
    lines.push(`DTSTART;VALUE=DATE:${compactDate(days.first)}`);
    lines.push(`DTEND;VALUE=DATE:${compactDate(exclusiveEndDate(days))}`);
  } else if (event.all_day) {
    // A row without dates (from before migrations/120, or a caller that did
    // not select them): read from the instants, as before.
    // RFC 5545 §3.6.1 wants an exclusive DTEND: the day after the last.
    // Every writer today stores the INCLUSIVE last day, so it gets +1:
    //
    //  - Tiedenwerk's own events (calendar/page.tsx handleAddEvent) and
    //    the Integration API: local 23:59:59.999 of the last day.
    //  - Google sync, and ICS and CalDAV imports (ics-fetcher.ts
    //    allDayEndAnchor, which CalDAV shares through caldav-client.ts):
    //    12:00 UTC of the last day.
    //
    // Rows imported from ICS or CalDAV before allDayEndAnchor still hold
    // the feed's raw DTEND, already exclusive: local midnight of the day
    // after. Only that form lands on local midnight, so a midnight end is
    // emitted as it is — adding a day would stretch the event by one.
    const dtend = isLocalMidnight(event.end_at, timeZone)
      ? icsDate(event.end_at, true, timeZone)
      : localDayPlusOne(event.end_at, timeZone);
    lines.push(`DTSTART;VALUE=DATE:${icsDate(event.start_at, true, timeZone)}`);
    lines.push(`DTEND;VALUE=DATE:${dtend}`);
  } else {
    lines.push(`DTSTART:${icsDate(event.start_at, false, timeZone)}`);
    lines.push(`DTEND:${icsDate(event.end_at, false, timeZone)}`);
  }

  lines.push(`SUMMARY:${icsEscape(event.title)}`);
  if (event.location) lines.push(`LOCATION:${icsEscape(event.location)}`);
  if (event.description) lines.push(`DESCRIPTION:${icsEscape(event.description)}`);

  lines.push("END:VEVENT");

  return lines;
}

/**
 * Wrap pre-built component lines in a VCALENDAR envelope, fold every
 * line to 75 octets, and join with CRLF. The single place that decides
 * what a Tiedenwerk-emitted iCalendar document looks like on the wire.
 */
export function wrapVCalendar(componentLines: string[], calendarName?: string): string {
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Tiedenwerk//Calendar//EN",
    "CALSCALE:GREGORIAN",
  ];
  if (calendarName) lines.push(`X-WR-CALNAME:${icsEscape(calendarName)}`);
  lines.push(...componentLines);
  lines.push("END:VCALENDAR");

  return lines.map(foldLine).join(CRLF) + CRLF;
}

/** UTC DTSTAMP for "now" — the moment a document is generated. */
export function icsDtstamp(timeZone: string): string {
  return icsDate(new Date().toISOString(), false, timeZone);
}

export function buildIcsCalendar(
  events: ExportEvent[],
  calendarName: string,
  timeZone: string
): string {
  const dtstamp = icsDtstamp(timeZone);
  const componentLines = events.flatMap((event) =>
    // `@kinboard` for good, not only until 2.0: every calendar app subscribed
    // to the feed keys its copy of an event on the UID, so another suffix
    // would show every event twice. It names nothing a person reads.
    buildVEventLines(event, `${event.id}@kinboard`, dtstamp, timeZone)
  );
  return wrapVCalendar(componentLines, calendarName);
}
