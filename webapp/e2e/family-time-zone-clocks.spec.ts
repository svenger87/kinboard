import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { addDays, familyDateKey, familyDayBounds } from "../src/lib/family-time";
import { zonedWallTimeToUtc } from "../src/lib/integration-event-input";
import { clockTime, inQuietHours } from "../src/lib/notifications/delivery";
import { immichTakenAt, photoTakenDateLabel } from "../src/lib/photo-info";
import { completionUpdate } from "../src/lib/task-completion";
import { nextWeekdayDueDate, recurringDueDayKeys } from "../src/lib/todo-recurrence";
import { toLocalDateKey } from "../src/lib/local-date";

/**
 * "Now" for a family is a wall clock in the family's time zone. Each check
 * takes the family zone as a parameter, and none may depend on the zone of
 * the process: run this file with `TZ=America/Los_Angeles` and
 * `TZ=Asia/Tokyo` in front of the command and it must stay green. The
 * process zone stands in for the server container (quiet hours, the family
 * summary) and for a tablet whose own zone is not the family's (tasks).
 */

const ZONES = ["Europe/Berlin", "Europe/London", "America/New_York", "Asia/Tokyo", "Pacific/Auckland", "UTC"];

/** Ordinary days and each zone's 2026 DST change days. */
const DAYS = ["2026-12-05", "2026-03-29", "2026-10-25", "2026-03-08", "2026-11-01", "2026-04-05", "2026-09-27"];

const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / 86_400_000;
/** The instant the wall clock in `zone` reads `hh:mm` on `day`. */
const wall = (day: string, hh: number, mm: number, zone: string) => zonedWallTimeToUtc(dayNumber(day), (hh * 60 + mm) * 60_000, zone);

// ── quiet hours ──────────────────────────────────────────────────────────────

test.describe("quiet hours are the family's wall clock", () => {
  // As the settings page stores them: Postgres `time` reads back with seconds.
  const night = { device_id: "d", quiet_hours_enabled: true, quiet_hours_start: "22:00:00", quiet_hours_end: "07:00:00" };
  const lunch = { device_id: "d", quiet_hours_enabled: true, quiet_hours_start: "12:00:00", quiet_hours_end: "14:00:00" };
  const TIMES: Array<[number, number, boolean, boolean]> = [
    // hh, mm, quiet at night, quiet at lunch
    [21, 59, false, false],
    [22, 0, true, false],
    [22, 1, true, false],
    [23, 30, true, false],
    [0, 30, true, false],
    [6, 59, true, false],
    [7, 0, true, false],
    [7, 1, false, false],
    [11, 59, false, false],
    [12, 0, false, true],
    [14, 0, false, true],
    [14, 1, false, false],
  ];

  for (const zone of ZONES) {
    test(`in ${zone}, on ordinary and DST days`, () => {
      const wrong: string[] = [];
      for (const day of DAYS) {
        for (const [hh, mm, quietNight, quietLunch] of TIMES) {
          const at = wall(day, hh, mm, zone);
          const label = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
          const now = clockTime(at, zone);
          if (now !== label) wrong.push(`${day} ${label} read as ${now}`);
          if (inQuietHours(night, now) !== quietNight) wrong.push(`${day} ${now} night: ${!quietNight}`);
          if (inQuietHours(lunch, now) !== quietLunch) wrong.push(`${day} ${now} lunch: ${!quietLunch}`);
        }
      }
      expect(wrong).toEqual([]);
    });
  }

  test("reads the clock in the family's zone, not the process's", () => {
    // 23:30 in New York is 05:30 in Berlin and 13:30 in Tokyo.
    const at = new Date("2026-12-04T04:30:00Z");
    expect(clockTime(at, "America/New_York")).toBe("23:30");
    expect(clockTime(at, "Europe/Berlin")).toBe("05:30");
    expect(clockTime(new Date("2026-12-04T00:05:00Z"), "UTC")).toBe("00:05");
    expect(inQuietHours(night, clockTime(at, "America/New_York"))).toBe(true);
    expect(inQuietHours(night, clockTime(new Date("2026-12-04T13:00:00Z"), "America/New_York"))).toBe(false);
  });

  test("every push route asks inQuietHours on the family's clock", () => {
    for (const f of [
      "src/app/api/notifications/send-batch/route.ts",
      "src/app/api/notifications/send-todo/route.ts",
      "src/app/api/cron/todo-reminders/route.ts",
      "src/app/api/cron/process-notifications/route.ts",
    ]) {
      const src = readFileSync(f, "utf8");
      expect(src, f).not.toMatch(/getHours\(\)/);
      expect(src, f).not.toMatch(/quiet_hours_start \|\|/);
      expect(src, f).toMatch(/clockTime\(new Date\(\), [A-Za-z]+\)/);
      if (!f.includes("process-notifications")) expect(src, f).toMatch(/inQuietHours\(prefs, currentTime\)/);
    }
  });
});

// ── the family summary's today ──────────────────────────────────────────────

test.describe("the family summary's today", () => {
  for (const zone of ZONES) {
    test(`runs from the family's midnight to the next in ${zone}`, () => {
      for (const day of DAYS) {
        for (const [hh, mm] of [[0, 10], [12, 0], [23, 50]]) {
          const now = wall(day, hh, mm, zone);
          const { start, end } = familyDayBounds(now, zone);
          expect(familyDateKey(start, zone), `${day} ${hh}:${mm}`).toBe(day);
          expect(familyDateKey(new Date(start.getTime() - 1), zone)).toBe(addDays(day, -1));
          expect(familyDateKey(end, zone)).toBe(addDays(day, 1));
          expect(familyDateKey(new Date(end.getTime() - 1), zone)).toBe(day);
          expect(start.getTime()).toBeLessThanOrEqual(now.getTime());
          expect(now.getTime()).toBeLessThan(end.getTime());
        }
      }
    });
  }

  test("a DST day is 23 or 25 hours long", () => {
    const hours = (day: string, zone: string) => {
      const { start, end } = familyDayBounds(wall(day, 12, 0, zone), zone);
      return (end.getTime() - start.getTime()) / 3_600_000;
    };
    expect(hours("2026-03-29", "Europe/Berlin")).toBe(23);
    expect(hours("2026-10-25", "Europe/London")).toBe(25);
    expect(hours("2026-03-08", "America/New_York")).toBe(23);
    expect(hours("2026-04-05", "Pacific/Auckland")).toBe(25);
    expect(hours("2026-09-27", "Pacific/Auckland")).toBe(23);
    expect(hours("2026-03-29", "Asia/Tokyo")).toBe(24);
  });

  test("events today and the next bin count from it, not from the server's midnight", () => {
    const src = readFileSync("src/app/api/integration/v1/family/summary/route.ts", "utf8");
    expect(src).not.toMatch(/new Date\(now\.getFullYear\(\)/);
    expect(src).toMatch(/familyDayBounds\(now, zone\)/);
  });
});

// ── Immich photo dates ──────────────────────────────────────────────────────

test.describe("an Immich photo's day", () => {
  test("is the day on the camera's clock, wherever the wall is", () => {
    // Immich's localDateTime is the camera's wall time written as if UTC.
    const label = (localDateTime: string | undefined) => {
      const { takenAt, takenAtUtcOffsetSec } = immichTakenAt(localDateTime);
      return photoTakenDateLabel(takenAt, takenAtUtcOffsetSec);
    };
    expect(label("2025-03-14T23:30:00.000Z")).toBe("2025/03/14");
    expect(label("2025-03-14T00:30:00.000Z")).toBe("2025/03/14");
    expect(label(undefined)).toBeNull();
  });

  test("the screensaver's Immich mapping uses it", () => {
    expect(readFileSync("src/hooks/use-photo-source.ts", "utf8")).toMatch(/immichTakenAt\(photo\.date\)/);
  });
});

// ── task days ───────────────────────────────────────────────────────────────

test.describe("a task's day is the family's, on a tablet in another zone", () => {
  // Late evening and just after midnight in the family's zone: one of the two
  // is another day in the process's zone for every pair of zones here.
  const MOMENTS: Array<[number, number]> = [[0, 30], [23, 30]];
  const DAY = "2026-12-07"; // a Monday

  for (const zone of ZONES) {
    test(`ticking, picked weekdays and repeat days in ${zone}`, () => {
      const wrong: string[] = [];
      for (const [hh, mm] of MOMENTS) {
        const now = wall(DAY, hh, mm, zone);
        const at = `${hh}:${mm}`;

        // The day a tick writes.
        const tick = completionUpdate({ recurrence: "daily" }, "completed", now, zone);
        if (tick.ok && tick.update.last_completed_day !== DAY) wrong.push(`${at} tick: ${tick.update.last_completed_day}`);

        // Mondays only, done just now (Monday): next due the Monday after.
        const doneToday = { recurrence: "days:MO", last_completed: now.toISOString() };
        const next = nextWeekdayDueDate(doneToday, [1], now, zone);
        if (!next || toLocalDateKey(next) !== "2026-12-14") wrong.push(`${at} next Monday: ${next && toLocalDateKey(next)}`);

        // Daily, done just now: due from tomorrow on.
        const daily = recurringDueDayKeys({ recurrence: "daily", last_completed: now.toISOString() }, DAY, DAY, "2026-12-10", zone);
        if (daily.join() !== "2026-12-08,2026-12-09,2026-12-10") wrong.push(`${at} daily: ${daily.join()}`);

        // Weekly, done just now: due a week on.
        const weekly = recurringDueDayKeys({ recurrence: "weekly", last_completed: now.toISOString() }, DAY, DAY, "2026-12-21", zone);
        if (weekly.join() !== "2026-12-14,2026-12-21") wrong.push(`${at} weekly: ${weekly.join()}`);

        // Mondays only, done just now: the Mondays after.
        const mondays = recurringDueDayKeys(doneToday, DAY, DAY, "2026-12-21", zone);
        if (mondays.join() !== "2026-12-14,2026-12-21") wrong.push(`${at} mondays: ${mondays.join()}`);
      }
      expect(wrong).toEqual([]);
    });
  }

  test("the tasks page ticks and counts on the family's day", () => {
    const page = readFileSync("src/app/todos/page.tsx", "utf8");
    expect(page).toMatch(/const timeZone = useFamilyTimeZone\(\);/);
    expect(page).toMatch(/const todayKey = dayKeyIn\(new Date\(\), timeZone\);/);
    expect(page).not.toMatch(/last_completed_day: toLocalDateKey\(\)/);
    expect(page).not.toMatch(/isRecurringTaskDue\([a-z]+\)/);
    expect(page).toMatch(/nextWeekdayDueDate\(todo, pickedDays, new Date\(\), timeZone\)/);
  });
});
