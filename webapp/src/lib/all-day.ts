import { addDays } from "@/lib/local-date";
import { zonedWallTimeToUtc } from "@/lib/integration-event-input";

/**
 * Which days an all-day event covers (#733): its dates, `events.starts_on`
 * and `events.ends_on` (first and last day, inclusive, `YYYY-MM-DD`). A date
 * has no zone, so the day is the same on every screen and in every zone --
 * UTC+13 included, where the 12:00 UTC instants subscriptions used to be
 * stored at were already the next day.
 *
 * Runs on the server and in the browser. Every writer builds its row with
 * allDayColumns, every reader asks allDayDays; nothing outside this file reads
 * an all-day event's day from start_at / end_at
 * (e2e/all-day-days-guard.spec.ts).
 */

export interface AllDayDays {
  /** First day, `YYYY-MM-DD`. */
  first: string;
  /** Last day, inclusive, `YYYY-MM-DD`. */
  last: string;
}

/** The columns the day decision needs; any events row has them. */
export interface AllDayRowLike {
  all_day?: boolean | null;
  starts_on?: string | null;
  ends_on?: string | null;
  start_at: string;
  end_at: string;
}

const DAY_MS = 86_400_000;
const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY_MS;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The columns an all-day event from `first` to `last` is written with. The
 * dates decide; the timestamps are the family's midnight to one millisecond
 * before the next one after `last`, the rule migrations/121 applies in the
 * database too (which recomputes them on every write, so a writer that does
 * not know the family's zone may pass any zone here).
 */
export function allDayColumns(first: string, last: string, timeZone: string) {
  if (!DATE.test(first) || !DATE.test(last)) throw new Error(`all-day dates must be YYYY-MM-DD: ${first}..${last}`);
  const end = last < first ? first : last;
  return {
    all_day: true as const,
    starts_on: first,
    ends_on: end,
    start_at: zonedWallTimeToUtc(dayNumber(first), 0, timeZone).toISOString(),
    end_at: new Date(zonedWallTimeToUtc(dayNumber(end) + 1, 0, timeZone).getTime() - 1).toISOString(),
  };
}

/** The `YYYY-MM-DD` of an instant in `timeZone`. */
function zoneDate(instantMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date(instantMs));
}

function timeOfDay(instantMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).format(new Date(instantMs));
}

/**
 * The days a row covers, or null for a timed event. The dates when the row
 * has them (every row since migrations/120); for a row without them -- an
 * optimistic copy, a row from a backup made before 120 -- the shape rule of
 * migrations/120 event_all_day_days, which the database applies to such a
 * row anyway.
 */
export function allDayDays(row: AllDayRowLike, timeZone: string): AllDayDays | null {
  if (!row.all_day) return null;
  if (row.starts_on && row.ends_on) {
    const first = row.starts_on.slice(0, 10);
    const last = row.ends_on.slice(0, 10);
    return { first, last: last < first ? first : last };
  }
  const start = Date.parse(row.start_at);
  const end = Date.parse(row.end_at);
  let first: string;
  let last: string;
  const noon = (ms: number, zone: string) => timeOfDay(ms, zone) === "12:00:00" && ms % 1000 === 0;
  if (end >= start && noon(start, "UTC") && noon(end, "UTC")) {
    first = new Date(start).toISOString().slice(0, 10);
    last = new Date(end).toISOString().slice(0, 10);
  } else if (end >= start && noon(start, timeZone) && noon(end, timeZone)) {
    first = zoneDate(start, timeZone);
    last = zoneDate(end, timeZone);
  } else if (end - start >= 22 * 3_600_000) {
    first = zoneDate(start + 12 * 3_600_000, timeZone);
    last = zoneDate(end - 12 * 3_600_000, timeZone);
  } else {
    first = zoneDate(start, timeZone);
    last = zoneDate(end > start ? end - 1 : start, timeZone);
  }
  return { first, last: last < first ? first : last };
}

/** Whether `day` (`YYYY-MM-DD`) is one of the days. */
export function coversDay(days: AllDayDays, day: string): boolean {
  return day >= days.first && day <= days.last;
}

/** The day after the last: iCalendar's and Google's exclusive end date. */
export function exclusiveEndDate(days: AllDayDays): string {
  return addDays(days.last, 1);
}

/**
 * The days as Dates at the viewer's local midnight of the first day and the
 * end of the last (23:59:59.999), the form the calendar screens draw: their
 * local-day arithmetic then lands on the event's own dates in any zone.
 */
export function allDayLocalRange(days: AllDayDays): { start: Date; end: Date } {
  const [fy, fm, fd] = days.first.split("-").map(Number);
  const [ly, lm, ld] = days.last.split("-").map(Number);
  return { start: new Date(fy, fm - 1, fd), end: new Date(ly, lm - 1, ld, 23, 59, 59, 999) };
}
