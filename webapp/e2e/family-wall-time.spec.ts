import { test, expect } from "@playwright/test";
import {
  familyDayKeyOf,
  familyNow,
  familyToday,
  familyTodayKey,
  fromFamilyWall,
  msUntilFamilyMidnight,
  toFamilyWall,
  wallDayKey,
} from "../src/lib/family-wall-time";
import { eventLocalFirstDay, eventLocalRange } from "../src/lib/all-day";
import { eventCoversDay, toCalendarEvent } from "../src/lib/calendar-event";
import { zonedWallTimeToUtc } from "../src/lib/integration-event-input";

/**
 * The board shows the family's time on every device (#700). An instant
 * becomes the family's wall time once (toFamilyWall): a Date whose local
 * fields read the family's clock, so the calendar's local-day and local-hour
 * arithmetic is the family's. A time typed on the screen goes back with
 * fromFamilyWall.
 *
 * The process zone stands in for the device: run this file with
 * `TZ=America/Los_Angeles`, `TZ=Pacific/Auckland`, `TZ=Asia/Tokyo` and
 * without TZ; it must stay green in each.
 */

const ZONES = ["Europe/Berlin", "Europe/London", "America/New_York", "Asia/Tokyo", "Pacific/Auckland", "UTC"];
/** Ordinary days and the 2026 DST change days of Europe, the US and New Zealand. */
const DAYS = ["2026-12-05", "2026-03-29", "2026-10-25", "2026-03-08", "2026-11-01", "2026-04-05", "2026-09-27"];
/** hh:mm on the family's clock: the two that change day, noon, and a DST-hour neighbour. */
const TIMES: Array<[number, number]> = [[23, 30], [0, 15], [12, 0], [3, 30]];

const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / 86_400_000;
const at = (day: string, hh: number, mm: number, zone: string) => zonedWallTimeToUtc(dayNumber(day), (hh * 60 + mm) * 60_000, zone);
const clock = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/** Whether `hh:mm` on `day` exists on this process's (the device's) clock. */
function existsOnDevice(day: string, hh: number, mm: number): boolean {
  const [y, m, d] = day.split("-").map(Number);
  const local = new Date(y, m - 1, d, hh, mm);
  return local.getHours() === hh && local.getMinutes() === mm;
}

test.describe("toFamilyWall and fromFamilyWall", () => {
  for (const zone of ZONES) {
    test(`${zone}: the wall time reads the family's clock, and goes back to the same instant`, () => {
      const wrong: string[] = [];
      for (const day of DAYS) {
        for (const [hh, mm] of TIMES) {
          const instant = at(day, hh, mm, zone);
          // A time the family's own clocks skip is not on its clock at all.
          const familyReads = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(instant);
          const familyDay = new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(instant);
          const wall = toFamilyWall(instant, zone);
          // The one limit: a wall time this device's clocks skip moves an hour on.
          if (!existsOnDevice(familyDay, Number(familyReads.slice(0, 2)), Number(familyReads.slice(3)))) continue;
          if (wallDayKey(wall) !== familyDay || clock(wall) !== familyReads) wrong.push(`${day} ${hh}:${mm}: ${wallDayKey(wall)} ${clock(wall)}, family ${familyDay} ${familyReads}`);
          if (fromFamilyWall(wall, zone).getTime() !== instant.getTime()) wrong.push(`${day} ${hh}:${mm}: back to ${fromFamilyWall(wall, zone).toISOString()}`);
          if (familyDayKeyOf(instant, zone) !== familyDay) wrong.push(`${day} ${hh}:${mm}: day key ${familyDayKeyOf(instant, zone)}`);
        }
      }
      expect(wrong).toEqual([]);
    });
  }

  test("without a family zone both are this device's own", () => {
    const instant = new Date("2026-12-05T22:30:00Z");
    expect(toFamilyWall(instant, undefined).getTime()).toBe(instant.getTime());
    expect(fromFamilyWall(instant, undefined).getTime()).toBe(instant.getTime());
    expect(familyDayKeyOf(instant, undefined)).toBe(wallDayKey(instant));
  });

  test("a time typed on the screen is the family's: 23:30 and 00:15 in Berlin", () => {
    // What the event dialog does: the picked day, setHours/setMinutes, fromWall.
    const typed = (day: string, hh: number, mm: number) => {
      const [y, m, d] = day.split("-").map(Number);
      return new Date(y, m - 1, d, hh, mm);
    };
    expect(fromFamilyWall(typed("2026-12-05", 23, 30), "Europe/Berlin").toISOString()).toBe("2026-12-05T22:30:00.000Z");
    expect(fromFamilyWall(typed("2026-12-06", 0, 15), "Europe/Berlin").toISOString()).toBe("2026-12-05T23:15:00.000Z");
    // Summer time: two hours.
    expect(fromFamilyWall(typed("2026-07-01", 23, 30), "Europe/Berlin").toISOString()).toBe("2026-07-01T21:30:00.000Z");
    // The morning Berlin moves its clocks: 01:30 is still winter time, 03:30 summer.
    expect(fromFamilyWall(typed("2026-03-29", 1, 30), "Europe/Berlin").toISOString()).toBe("2026-03-29T00:30:00.000Z");
    expect(fromFamilyWall(typed("2026-03-29", 3, 30), "Europe/Berlin").toISOString()).toBe("2026-03-29T01:30:00.000Z");
  });
});

test.describe("the family's now and today", () => {
  test("today is the family's day, not this device's", () => {
    // 23:30 UTC on 5 December: the 6th in Berlin and Auckland, the 5th in New York.
    const now = Date.parse("2026-12-05T23:30:00Z");
    expect(familyTodayKey("Europe/Berlin", now)).toBe("2026-12-06");
    expect(familyTodayKey("Pacific/Auckland", now)).toBe("2026-12-06");
    expect(familyTodayKey("America/New_York", now)).toBe("2026-12-05");
    expect(clock(familyNow("Europe/Berlin", now))).toBe("00:30");
    expect(wallDayKey(familyToday("America/New_York", now))).toBe("2026-12-05");
    expect(clock(familyToday("America/New_York", now))).toBe("00:00");
  });

  test("the family's next midnight, 23 and 25 hour days included", () => {
    // 22:00 in Berlin: two hours to go.
    expect(msUntilFamilyMidnight("Europe/Berlin", Date.parse("2026-12-05T21:00:00Z"))).toBe(2 * 3_600_000);
    // 23:00 in New York on the evening of 31 October: one hour, whatever the device.
    expect(msUntilFamilyMidnight("America/New_York", Date.parse("2026-11-01T03:00:00Z"))).toBe(3_600_000);
    // Never less than a second.
    expect(msUntilFamilyMidnight("UTC", Date.parse("2026-12-05T23:59:59.999Z"))).toBe(1000);
  });
});

test.describe("events as the calendar draws them", () => {
  const timed = (start: string, end: string) => ({ all_day: false, starts_on: null, ends_on: null, start_at: start, end_at: end });

  test("a Berlin family's 23:30 and 00:15 events are on their Berlin days on any device", () => {
    const late = timed("2026-12-05T22:30:00Z", "2026-12-05T22:50:00Z"); // 23:30-23:50 on the 5th
    const early = timed("2026-12-05T23:15:00Z", "2026-12-05T23:45:00Z"); // 00:15-00:45 on the 6th
    const lateRange = eventLocalRange(late, "Europe/Berlin");
    const earlyRange = eventLocalRange(early, "Europe/Berlin");
    expect([wallDayKey(lateRange.start), clock(lateRange.start), clock(lateRange.end)]).toEqual(["2026-12-05", "23:30", "23:50"]);
    expect([wallDayKey(earlyRange.start), clock(earlyRange.start)]).toEqual(["2026-12-06", "00:15"]);
    expect(eventLocalFirstDay(late, "Europe/Berlin")).toBe("2026-12-05");
    expect(eventLocalFirstDay(early, "Europe/Berlin")).toBe("2026-12-06");

    const ev = toCalendarEvent({ id: "e", calendar_id: "c", title: "x", ...early } as never, [], "Europe/Berlin");
    expect(eventCoversDay(ev, new Date(2026, 11, 6))).toBe(true);
    expect(eventCoversDay(ev, new Date(2026, 11, 5))).toBe(false);
  });

  test("on the day Berlin moves to summer time", () => {
    // 01:30 CET and 03:30 CEST on 29 March are an hour apart.
    const ev = timed("2026-03-29T00:30:00Z", "2026-03-29T01:30:00Z");
    const range = eventLocalRange(ev, "Europe/Berlin");
    expect([wallDayKey(range.start), clock(range.start), clock(range.end)]).toEqual(["2026-03-29", "01:30", "03:30"]);
  });

  test("an all-day event keeps its own dates", () => {
    const allDay = { all_day: true, starts_on: "2026-12-05", ends_on: "2026-12-06", start_at: "2026-12-04T23:00:00Z", end_at: "2026-12-06T22:59:59.999Z" };
    for (const zone of [undefined, ...ZONES]) {
      const range = eventLocalRange(allDay, zone);
      expect([wallDayKey(range.start), wallDayKey(range.end)]).toEqual(["2026-12-05", "2026-12-06"]);
    }
  });
});
