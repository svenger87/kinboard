import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { eventCoversDay, lastCoveredInstant, spansSeveralDays } from "../src/lib/calendar-event";
import { visibleHourRange } from "../src/lib/calendar-layout";
import { codeOnly } from "./source-helpers";

/**
 * An event's end is exclusive. A film night from 20:00 to 00:00 ends as the
 * next day begins, but the week view, the month view and the day panel read
 * the end as a day and showed it on both: in the week's all-day row across
 * two days, in two month cells, in the next day's list.
 *
 * And a short event late in the evening (23:45-23:55) was drawn below the
 * week grid: the grid's last hour came from the event's end stretched to the
 * minimum slot, 00:09, which read as hour 0, so the grid stopped at 22:00.
 *
 * Local dates throughout, so the spec reads the same in every zone.
 */

const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min);

test.describe("which days an event is on", () => {
  const filmNight = { start: at(2026, 12, 31, 20), end: at(2027, 1, 1, 0) };

  test("an event ending at 00:00 is on its own day only", () => {
    expect(eventCoversDay(filmNight, at(2026, 12, 31))).toBe(true);
    expect(eventCoversDay(filmNight, at(2027, 1, 1)), "shown on the next day too").toBe(false);
    expect(spansSeveralDays(filmNight), "drawn as a two-day bar").toBe(false);
    expect(lastCoveredInstant(filmNight).getDate()).toBe(31);
  });

  test("one ending a minute later is on both", () => {
    const later = { start: at(2026, 12, 31, 20), end: at(2027, 1, 1, 0, 1) };
    expect(eventCoversDay(later, at(2027, 1, 1))).toBe(true);
    expect(spansSeveralDays(later)).toBe(true);
  });

  test("a timed event across days covers each day from its start to its last minute", () => {
    const trip = { start: at(2026, 12, 4, 10), end: at(2026, 12, 7, 0) };
    expect([3, 4, 5, 6, 7].map((d) => eventCoversDay(trip, at(2026, 12, d)))).toEqual([false, true, true, true, false]);
  });

  test("all-day ends in every stored form keep their last day", () => {
    // The app's own: local 23:59:59.999 of the inclusive last day.
    const own = { start: at(2026, 12, 5), end: new Date(2026, 11, 6, 23, 59, 59, 999) };
    expect(eventCoversDay(own, at(2026, 12, 6))).toBe(true);
    expect(eventCoversDay(own, at(2026, 12, 7))).toBe(false);
    // An old import's raw exclusive DTEND: local midnight of the day after.
    const legacy = { start: at(2026, 12, 5), end: at(2026, 12, 7) };
    expect(eventCoversDay(legacy, at(2026, 12, 6))).toBe(true);
    expect(eventCoversDay(legacy, at(2026, 12, 7))).toBe(false);
    // A one-day event stored with start == end is still on its day.
    const point = { start: at(2026, 12, 5, 9), end: at(2026, 12, 5, 9) };
    expect(eventCoversDay(point, at(2026, 12, 5))).toBe(true);
    expect(spansSeveralDays(point)).toBe(false);
  });

  test("the week view, the month view and the day panel all use it", () => {
    for (const f of ["src/components/calendar/week-view.tsx", "src/components/calendar/month-view.tsx", "src/app/calendar/page.tsx"]) {
      const src = codeOnly(readFileSync(f, "utf8"));
      expect(src, f).toContain("const eventOccursOnDay = eventCoversDay;");
      expect(src, `${f} reads an event's end as a day again`).not.toMatch(/endOfDay\(event\.end\)/);
    }
  });
});

test.describe("the week grid reaches a late event", () => {
  const ev = (start: Date, end: Date) => ({ id: "e", start, end });

  test("a 23:45-23:55 event runs the grid to midnight", () => {
    expect(visibleHourRange([ev(at(2026, 12, 4, 23, 45), at(2026, 12, 4, 23, 55))])).toEqual({ startHour: 6, endHour: 24 });
  });

  test("an event ending at 00:00 runs the grid to midnight", () => {
    expect(visibleHourRange([ev(at(2026, 12, 4, 20), at(2026, 12, 5, 0))])).toEqual({ startHour: 6, endHour: 24 });
  });

  test("earlier events keep the usual grid", () => {
    expect(visibleHourRange([ev(at(2026, 12, 4, 22, 0), at(2026, 12, 4, 22, 30))])).toEqual({ startHour: 6, endHour: 23 });
    // Stretched to the minimum slot (24 min) it still ends before midnight.
    expect(visibleHourRange([ev(at(2026, 12, 4, 23, 30), at(2026, 12, 4, 23, 35))])).toEqual({ startHour: 6, endHour: 24 });
    expect(visibleHourRange([ev(at(2026, 12, 4, 9), at(2026, 12, 4, 10))])).toEqual({ startHour: 6, endHour: 22 });
  });
});
