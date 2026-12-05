import { allDayDays } from "../../src/lib/all-day";

/**
 * Events rows as the database holds them since migrations/120: an all-day
 * row always has starts_on / ends_on (events_all_day_days_check), filled
 * by the trigger from the timestamps when a writer leaves them out. Fake
 * clients seed their tables through this (in place), so a query that matches all-day
 * events by their dates sees what a real one would.
 */
export function seedStoredDays(rows: Record<string, unknown>[] | undefined, timeZone: string): void {
  for (const row of rows ?? []) {
    if (!row.all_day || (row.starts_on && row.ends_on) || typeof row.start_at !== "string") continue;
    const days = allDayDays(row as never, timeZone);
    if (days) Object.assign(row, { starts_on: days.first, ends_on: days.last });
  }
}
