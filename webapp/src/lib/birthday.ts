import {
  differenceInDays,
  differenceInYears,
  setYear,
  addYears,
  parseISO,
  startOfDay,
} from "date-fns";

/**
 * Parse a "YYYY-MM-DD" birthday string as a LOCAL date (not UTC).
 * Appends T12:00:00 so timezone offsets never shift the calendar day.
 */
export function parseBirthdayDate(dateStr: string): Date {
  return parseISO(dateStr + "T12:00:00");
}

/**
 * The next occurrence (this year, or next year if already past).
 * `now` defaults to the current date; pass a tick value (see `useToday`) so
 * callers recompute when the calendar day rolls over.
 */
export function getNextBirthday(date: Date, now: Date = new Date()): Date {
  const today = startOfDay(now);
  const thisYearBirthday = startOfDay(setYear(date, today.getFullYear()));
  if (differenceInDays(today, thisYearBirthday) > 0) {
    return addYears(thisYearBirthday, 1);
  }
  return thisYearBirthday;
}

/** Whole days from today until the next birthday. */
export function getDaysUntilBirthday(date: Date, now: Date = new Date()): number {
  const nextBirthday = getNextBirthday(date, now);
  return differenceInDays(startOfDay(nextBirthday), startOfDay(now));
}

/** Current age in whole years. */
export function getAge(date: Date, now: Date = new Date()): number {
  return differenceInYears(startOfDay(now), startOfDay(date));
}

/** Age the person turns on their next birthday. */
export function getUpcomingAge(date: Date, now: Date = new Date()): number {
  const nextBirthday = getNextBirthday(date, now);
  return differenceInYears(nextBirthday, startOfDay(date));
}

/**
 * The year a birthday is stored in when nobody knows the birth year.
 *
 * `birthdays.date` is a DATE and NOT NULL, so a birthday without a year still
 * needs one. 2400 because it is a leap year (29 February fits) and lies in the
 * future: every check below, and every older image that still runs the
 * `year < this year` test after a rollback, reads it as "no year" without
 * knowing about this constant. A year in the past (1904, Apple's 1604) would
 * read as a real one there and announce a 122nd birthday. Migration 102 keeps
 * `birthdays.year_known` in step with it.
 */
export const UNKNOWN_BIRTH_YEAR = 2400;

/** `YYYY-MM-DD` to store for a birthday on `month`/`day` whose year is unknown. */
export function yearlessBirthdayDate(month: number, day: number): string {
  return `${UNKNOWN_BIRTH_YEAR}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Whether a stored birthday actually carries a birth year.
 *
 * Two kinds of "no year" exist in stored data:
 *
 * - Since migration 102 a birthday without a year is stored in
 *   UNKNOWN_BIRTH_YEAR (and `year_known` is false). That year lies in the
 *   future, so the test below is false for it.
 * - Before that, leaving the year blank in the birthday form stored the
 *   date with the *current* year. Every age derived from it is 0, which is
 *   how "Nils turns 0" reached the dashboard for someone whose birth year
 *   nobody knew. A child genuinely born that year is indistinguishable from a
 *   missing year in those rows, and saying nothing is the better failure of
 *   the two. (Editing such a row in the form stores it the new way.)
 *
 * Check this before showing an age. `yearKnown` is the row's `year_known`
 * where the caller has it; false always wins.
 */
export function hasBirthYear(date: Date, now: Date = new Date(), yearKnown?: boolean | null): boolean {
  if (yearKnown === false) return false;
  return date.getFullYear() < now.getFullYear();
}

/** The same test on a stored `YYYY-MM-DD` string, in the family's `today` (`YYYY-MM-DD`). */
export function storedDateHasYear(date: string, today: string, yearKnown?: boolean | null): boolean {
  if (yearKnown === false) return false;
  return Number(date.slice(0, 4)) < Number(today.slice(0, 4));
}
