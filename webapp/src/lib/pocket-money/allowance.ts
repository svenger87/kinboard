/**
 * When the allowance is paid, and when it lands next.
 *
 * This exists because "the biweekly drop isn't happening" was reported
 * as a bug when the cron was in fact paying perfectly on schedule — the
 * app simply never showed when the next one was due, so ten quiet days
 * were indistinguishable from a broken job. `last_allowance_at` was
 * stored and never rendered anywhere.
 *
 * The prediction must match `/api/cron/process-allowance` exactly, or it
 * replaces one confusion with a worse one — so both use allowanceDue
 * below: the cron asks it about now, the prediction about each coming
 * day. It pays when BOTH hold:
 *
 *   1. today's UTC day-of-week equals `allowance_day_of_week`, and
 *   2. enough has passed since the last payment:
 *      - paid last on that same weekday: at least (interval - 1) days
 *        — the -1 absorbs an hour of cron jitter without letting a
 *        fortnightly allowance land weekly;
 *      - paid last on another weekday (a parent moved the pay day):
 *        more than half the interval, in calendar days — 4 for weekly,
 *        8 for fortnightly, 15 for every four weeks. Moving the day must
 *        neither pay a second time within days (a fortnightly allowance
 *        paid on Monday was paid again on Tuesday when the day moved
 *        there) nor make a child wait a whole extra interval. A new day
 *        that comes sooner than that waits for its next occurrence.
 *
 * Condition 1 is why this can't just add `interval` days: an interval
 * that isn't a multiple of 7 drifts off the configured weekday, and the
 * cron will wait for that weekday to come round again.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export interface NextAllowanceArgs {
  /** ISO timestamp of the last payment; null for an account never paid. */
  lastAllowanceAt: string | null;
  /** Cadence in days: 7 weekly, 14 fortnightly, 28 every four weeks. */
  intervalDays: number;
  /** UTC day of week the cron pays on (0 = Sunday, matching getUTCDay). */
  dayOfWeek: number;
  /** Injectable for tests; defaults to now. */
  now?: Date;
}

export interface AllowanceDueArgs {
  /** ISO timestamp of the last payment; null for an account never paid. */
  lastAllowanceAt: string | null;
  /** Cadence in days: 7 weekly, 14 fortnightly, 28 every four weeks. */
  intervalDays: number;
  /** UTC day of week the cron pays on (0 = Sunday, matching getUTCDay). */
  dayOfWeek: number;
  /** The moment asked about. */
  now: Date;
}

/**
 * Calendar days since the last payment a moved pay day waits for: more
 * than half the interval (weekly 4, fortnightly 8, 28 days 15, 30 days 16).
 */
export function movedDayWaitDays(intervalDays: number): number {
  return Math.floor(Math.max(1, Math.floor(intervalDays)) / 2) + 1;
}

/** True when the cron pays this allowance at `now` (the rule above). */
export function allowanceDue({ lastAllowanceAt, intervalDays, dayOfWeek, now }: AllowanceDueArgs): boolean {
  if (now.getUTCDay() !== dayOfWeek) return false;
  if (!lastAllowanceAt) return true;
  const last = new Date(lastAllowanceAt);
  if (Number.isNaN(last.getTime())) return true;
  const interval = Math.max(1, Math.floor(intervalDays));
  if (last.getUTCDay() === dayOfWeek) {
    return now.getTime() - last.getTime() >= (interval - 1) * DAY_MS;
  }
  const days = Math.round((startOfUtcDay(now).getTime() - startOfUtcDay(last).getTime()) / DAY_MS);
  return days >= movedDayWaitDays(interval);
}

/**
 * The next payment date, or null when the account has no allowance
 * configured. Returned at UTC midnight of the paying day — the cron runs
 * hourly and pays on its first tick of a day allowanceDue says yes to, so
 * the date is meaningful but the time of day is not.
 */
export function nextAllowanceDate({
  lastAllowanceAt,
  intervalDays,
  dayOfWeek,
  now = new Date(),
}: NextAllowanceArgs): Date | null {
  const interval = Math.max(1, Math.floor(intervalDays));
  if (!Number.isFinite(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) return null;

  // The first day from today on which the cron would pay, asked at that
  // day's last moment: the cron fires hourly, so a day whose last run
  // passes pays that day. Never the past: an overdue allowance (the
  // container was down, say) is due at the next opportunity, not the one
  // it missed. The interval plus a week holds the answer.
  const todayUtc = startOfUtcDay(now);
  for (let i = 0; i <= interval + 7; i++) {
    const day = new Date(todayUtc.getTime() + i * DAY_MS);
    const endOfDay = new Date(day.getTime() + DAY_MS - 1);
    if (allowanceDue({ lastAllowanceAt, intervalDays: interval, dayOfWeek, now: endOfDay })) return day;
  }
  return null;
}

function startOfUtcDay(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
}

/**
 * Whole days from today until the next allowance. 0 means today.
 *
 * Both sides are floored to UTC midnight, so this counts calendar days
 * rather than 24-hour blocks — "in 1 day" should mean tomorrow, not
 * some time in the next 48 hours.
 */
export function daysUntil(target: Date, now: Date = new Date()): number {
  const today = startOfUtcDay(now).getTime();
  const then = startOfUtcDay(target).getTime();
  return Math.max(0, Math.round((then - today) / DAY_MS));
}
