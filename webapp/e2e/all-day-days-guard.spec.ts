import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Nothing decides which day an all-day event is on from its timestamps
 * (#733). The days are events.starts_on / ends_on, read through
 * lib/all-day.ts (allDayDays, eventLocalRange, eventLocalFirstDay,
 * overlapFilter, overlapsRange); start_at / end_at of an all-day row are the
 * family's midnight, or 12:00 UTC on a row not yet rewritten, and neither is
 * the day everywhere.
 *
 * Two checks over every file under src/:
 *
 *  1. A line that turns start_at / end_at into a day (a date key, a local
 *     day, isToday, startOfDay, slicing an ISO string …) must go through one
 *     of the helpers on that line, or be listed below with its reason.
 *  2. In a file that knows about all-day events, a line that makes a Date
 *     straight from an event's start_at / end_at is listed below with its
 *     reason (a timed-only path, an instant that is not a day), or uses the
 *     helpers.
 *
 * And the readers the issue names must use the helpers at all.
 */

const SRC = join(__dirname, "..", "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

const HELPERS = /allDayDays\(|eventLocalRange\(|eventLocalFirstDay\(|overlapFilter\(|overlapsRange\(|allDayColumns\(/;
const INSTANT = /\b(start_at|end_at|startAt|endAt)\b/;
const TO_DAY = /DateKey\(|localDayString\(|lastDayCovered\(|allDayStartDate\(|allDayEndExclusiveDate\(|zonedDayNumber\(|isToday\(|isTomorrow\(|startOfDay\(|isSameDay\(|\.slice\(0, ?10\)|split\("T"\)/;
const DATE_OF_EVENT = /new Date\(\s*\w+\.(start_at|end_at)\s*\)/;
const KNOWS_ALL_DAY = /\ball_day\b|\ballDay\b/;

/** file (relative to src/) → line patterns allowed there, each with why. */
const ALLOWED: Record<string, { pattern: RegExp; why: string }[]> = {
  "lib/all-day.ts": [{ pattern: /./, why: "the helpers themselves" }],
  "types/database.generated.ts": [{ pattern: /./, why: "generated types" }],
  "lib/ics-export.ts": [
    { pattern: /export function allDay(Start|EndExclusive)Date/, why: "the fallback readers for a row without dates, defined" },
  ],
  "lib/google-event-times.ts": [
    { pattern: /isDay\((startsOn|endsOn)\) \?/, why: "the dates first; the instant only for a caller that sends none" },
  ],
  "lib/integration-event-input.ts": [
    { pattern: /existing\.(starts_on|ends_on) \?/, why: "the stored date first; the instant only for a row from before migrations/120" },
  ],
  "lib/school-day-rule.ts": [
    { pattern: /export function lastDayCovered|const (start|end) = new Date\(row\.(start_at|end_at)\)/, why: "timed events on a holiday calendar; all-day ones return above through allDayDays" },
    { pattern: /endsOn: lastDayCovered\(/, why: "the same timed-event branch" },
  ],
  "lib/event-series.ts": [
    { pattern: /wallParts\(new Date\(occurrence\.(start_at|end_at)\)/, why: "a series occurrence's wall day and time in the series zone, which is how a series is made" },
  ],
  "lib/event-series-input.ts": [{ pattern: /new Date\(body\.(start_at|end_at)\)/, why: "parses the request, decides no day" }],
  "components/widgets/today-strip.tsx": [
    { pattern: /new Date\(\w+\.(start_at|end_at)\)/, why: "timed events only: all-day ones are filtered out first" },
  ],
  "components/layouts/home-widgets/today-strip.tsx": [
    { pattern: /new Date\(\w+\.start_at\)/, why: "timed events only: all-day ones are filtered out first" },
  ],
  "hooks/use-screensaver-data.ts": [
    { pattern: /start: new Date\(e\.start_at\),/, why: "nextEventLine, which skips all-day events" },
  ],
  "app/api/cron/schedule-event-reminders/route.ts": [
    { pattern: /new Date\(event\.start_at\)/, why: "reminders are for timed events only (all_day = false)" },
  ],
  "app/api/integration/v1/family/summary/route.ts": [
    { pattern: /e\.days \?|new Date\(e\.start_at\) >= now|new Date\(upcoming\.start_at\)/, why: "timed branch, or an all-day start_at already rebuilt from its date" },
  ],
  "lib/integration-week-summary.ts": [
    { pattern: /time\.format\(new Date\(e\.start_at\)\)/, why: "the clock time of a timed event" },
  ],
};

function allowed(file: string, line: string): boolean {
  return (ALLOWED[file] ?? []).some((a) => a.pattern.test(line));
}

function violations(): string[] {
  const out: string[] = [];
  for (const path of files(SRC)) {
    const file = relative(SRC, path).replaceAll("\\", "/");
    const text = readFileSync(path, "utf8");
    const knows = KNOWS_ALL_DAY.test(text);
    text.split("\n").forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line) || HELPERS.test(line) || allowed(file, line)) return;
      if (INSTANT.test(line) && TO_DAY.test(line)) out.push(`${file}:${i + 1} reads a day from a timestamp: ${line.trim()}`);
      else if (knows && DATE_OF_EVENT.test(line)) out.push(`${file}:${i + 1} makes a Date of an event's timestamp: ${line.trim()}`);
    });
  }
  return out;
}

test("no all-day event's day is read from its timestamps outside lib/all-day.ts", () => {
  expect(violations()).toEqual([]);
});

test("every allowance still matches a line, so the list cannot rot", () => {
  const unused: string[] = [];
  for (const [file, entries] of Object.entries(ALLOWED)) {
    let text = "";
    try { text = readFileSync(join(SRC, file), "utf8"); } catch { unused.push(`${file}: no such file`); continue; }
    for (const entry of entries) if (!text.split("\n").some((l) => entry.pattern.test(l))) unused.push(`${file}: ${entry.pattern}`);
  }
  expect(unused).toEqual([]);
});

test("the readers #733 names decide the day through lib/all-day.ts", () => {
  const readers = [
    "lib/calendar-event.ts", // calendar page, week and month views, day panel, designed-Home calendar
    "lib/home-data.ts", // Home widgets' shared window
    "components/widgets/upcoming-events.tsx",
    "components/layouts/home-widgets/upcoming-events.tsx",
    "components/widgets/family-members.tsx",
    "hooks/use-screensaver-data.ts",
    "hooks/use-supabase-queries.ts", // the range fetch
    "lib/holiday-entries.ts",
    "lib/school-day-rule.ts",
    "lib/school-days.ts",
    "app/api/integration/v1/family/summary/route.ts",
    "lib/integration-week-summary.ts",
    "lib/integration-event-search.ts",
    "lib/ics-export.ts", // outbound feed and CalDAV write-through
    "app/calendar/page.tsx",
  ];
  const missing = readers.filter((file) => !/from "@\/lib\/all-day"/.test(readFileSync(join(SRC, file), "utf8")));
  expect(missing).toEqual([]);
});

test("the guard catches the old forms", () => {
  const line = (s: string) => (INSTANT.test(s) && TO_DAY.test(s)) || DATE_OF_EVENT.test(s);
  expect(line("const day = toLocalDateKey(new Date(event.start_at));")).toBe(true);
  expect(line("date: familyDateKey(new Date(row.start_at), zone),")).toBe(true);
  expect(line("start: new Date(event.start_at),")).toBe(true);
  expect(line('return start_at.split("T")[0];')).toBe(true);
  expect(HELPERS.test("date: allDayDays(row, zone)?.first ?? familyDateKey(new Date(row.start_at), zone),")).toBe(true);
});
