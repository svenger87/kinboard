import { allDayEndExclusiveDate, allDayStartDate } from "@/lib/ics-export";
import { addDays } from "@/lib/local-date";
import { zonedWallTimeToUtc } from "@/lib/integration-event-input";

/**
 * How an event's times cross between Tiedenwerk and Google Calendar, always
 * in the family's zone — never the server container's, and never the UTC
 * date of an instant.
 *
 * Writing (/api/google/events): an all-day event is a calendar date on
 * Google, with an exclusive end; a timed one an instant with a zone.
 *
 * Reading (lib/google-calendar-sync.ts): Google's all-day dates become the
 * stored row's start_at / end_at.
 */

export interface GoogleEventTime {
  date?: string | null;
  dateTime?: string | null;
  timeZone?: string | null;
}

/**
 * The `start` Google gets for a stored `start_at`. An all-day row from the
 * board starts at local midnight of its first day; its date is read in the
 * family's zone, the same way the outbound ICS feed and CalDAV read it
 * (lib/ics-export.ts). Taking the UTC date instead put every all-day event
 * written from a board east of UTC on the day before.
 */
export function googleEventStart(startAt: string, allDay: boolean, timeZone: string, startsOn?: unknown): GoogleEventTime {
  if (!allDay) return { dateTime: startAt, timeZone };
  // The event's own first day when the caller has it (#733); the instant,
  // read in the family's zone, only for a caller that does not send it.
  return { date: isDay(startsOn) ? startsOn : allDayStartDate(startAt, timeZone) };
}

/** The `end` Google gets for a stored `end_at`: for an all-day event the day after the last. */
export function googleEventEnd(endAt: string, allDay: boolean, timeZone: string, endsOn?: unknown): GoogleEventTime {
  if (!allDay) return { dateTime: endAt, timeZone };
  return { date: isDay(endsOn) ? addDays(endsOn, 1) : allDayEndExclusiveDate(endAt, timeZone) };
}

function isDay(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/**
 * A start or end for `events.patch`, which merges: a stale `dateTime` beside
 * a new `date` (or the other way round) is refused, so the other kind's
 * fields are cleared — as syncUpdatedCalendarEvent does.
 */
export function forPatch(time: GoogleEventTime): GoogleEventTime {
  return time.date ? { date: time.date, dateTime: null, timeZone: null } : { ...time, date: null };
}

/**
 * The instant an all-day `day` is stored at: 12:00 UTC, as ICS and CalDAV
 * subscriptions store theirs (lib/ics-fetcher.ts allDayAnchor), so long as
 * that instant falls on `day` in the family's zone — everywhere from UTC-11
 * to UTC+11, so no row stored before changes. Further east (New Zealand in
 * summer, Tonga, Samoa) 12:00 UTC is already the next day there, and the
 * event showed a day late; there it is noon in the family's zone instead.
 */
function allDayAnchor(day: string, timeZone: string): string {
  const noonUtc = `${day}T12:00:00Z`;
  const onDay = new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date(noonUtc)) === day;
  if (onDay) return noonUtc;
  return zonedWallTimeToUtc(Date.parse(`${day}T00:00:00Z`) / 86_400_000, 12 * 3_600_000, timeZone).toISOString();
}

/**
 * The stored start_at / end_at for a Google all-day event, from Google's
 * `date` values: the end is exclusive there and inclusive in the row. Date
 * arithmetic on the strings — the old version stepped back a day with the
 * server's local `setDate`, which is the server's zone again.
 */
export function googleAllDayRow(
  startDate: string,
  endDateExclusive: string,
  timeZone: string,
): { startAt: string; endAt: string; startsOn: string; endsOn: string } {
  const lastDay = addDays(endDateExclusive, -1);
  const endsOn = lastDay < startDate ? startDate : lastDay;
  const startAt = allDayAnchor(startDate, timeZone);
  const endAt = allDayAnchor(endsOn, timeZone);
  // The dates are what is stored as the event's days (#733); the database
  // sets start_at / end_at from them (migrations/121).
  return { startAt, endAt, startsOn: startDate, endsOn };
}
