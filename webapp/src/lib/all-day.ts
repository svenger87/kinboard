import { addDays } from "@/lib/local-date";
import { zonedWallTimeToUtc } from "@/lib/integration-event-input";
import { toFamilyWall, wallDayKey } from "@/lib/family-wall-time";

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
  /** Missing reads as zero length. */
  end_at?: string | null;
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
  const end = Date.parse(row.end_at ?? row.start_at);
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

/**
 * A PostgREST `or` filter for events that overlap a range: an all-day event
 * by its dates (`firstDay`..`lastDay`, inclusive), any other by its instants
 * (`start`..`end`, ISO). Every query that looks for events in a range uses
 * this, so an all-day event is found on its own days, not on the instants
 * stored beside them (#733).
 */
export function overlapFilter(range: { firstDay: string; lastDay: string; start: string; end: string }): string {
  for (const day of [range.firstDay, range.lastDay]) {
    if (!DATE.test(day)) throw new Error(`overlapFilter: not a YYYY-MM-DD day: ${day}`);
  }
  for (const iso of [range.start, range.end]) {
    if (Number.isNaN(Date.parse(iso)) || /[,()"]/.test(iso)) throw new Error(`overlapFilter: not an instant: ${iso}`);
  }
  return `and(all_day.is.true,starts_on.lte.${range.lastDay},ends_on.gte.${range.firstDay}),` +
    `and(all_day.not.is.true,start_at.lte.${range.end},end_at.gte.${range.start})`;
}

/**
 * How far an all-day event's stored instants can lie outside its days: the
 * family's midnight in the furthest zones (UTC-12 to UTC+14), or 12:00 UTC on
 * a row not rewritten since migrations/121. A query that may not use
 * overlapFilter (the event search keeps its filters single-valued) widens
 * its instant window by this and keeps an all-day row only if
 * overlapsRange says so.
 */
export const ALL_DAY_PAD_MS = 14 * 3_600_000;

/**
 * Whether a row overlaps a range: an all-day one when its days meet
 * `firstDay`..`lastDay`, any other when its instants meet `[start, end)`.
 */
export function overlapsRange(
  row: AllDayRowLike,
  range: { firstDay: string; lastDay: string; start: Date; end: Date },
  timeZone: string,
): boolean {
  const days = allDayDays(row, timeZone);
  if (days) return days.first <= range.lastDay && days.last >= range.firstDay;
  return Date.parse(row.start_at) < range.end.getTime() && Date.parse(row.end_at ?? row.start_at) > range.start.getTime();
}

const viewerZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * An event as a screen draws it: an all-day one from the viewer's midnight of
 * its first day to the end of its last (allDayLocalRange), any other at its
 * instants as the family's wall time (lib/family-wall-time.ts) -- `zone` is
 * the family's zone, or undefined for the device's own. Every list, widget
 * and calendar view takes its Dates from here.
 */
export function eventLocalRange(row: AllDayRowLike, zone: string | undefined): { start: Date; end: Date } {
  const days = allDayDays(row, zone ?? viewerZone());
  return days
    ? allDayLocalRange(days)
    : { start: toFamilyWall(row.start_at, zone), end: toFamilyWall(row.end_at ?? row.start_at, zone) };
}

/**
 * The first day a screen files an event under, `YYYY-MM-DD`: an all-day one's
 * date, else the family's day of its start (`zone` as for eventLocalRange).
 */
export function eventLocalFirstDay(row: AllDayRowLike, zone: string | undefined): string {
  const days = allDayDays(row, zone ?? viewerZone());
  if (days) return days.first;
  return wallDayKey(toFamilyWall(row.start_at, zone));
}
