import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { addDays, familyDateKey } from "../src/lib/family-time";
import { zonedWallTimeToUtc } from "../src/lib/integration-event-input";
import { forPatch, googleAllDayRow, googleEventEnd, googleEventStart } from "../src/lib/google-event-times";
import { buildIcsCalendar } from "../src/lib/ics-export";
import { buildCaldavCalendarObject } from "../src/lib/caldav-serialize";

/**
 * An all-day event is a calendar date in the family's zone, and a timed one
 * an instant shown in the family's zone. Every check here takes the family
 * zone as a parameter, and none may depend on the zone of the process that
 * runs it: run this file with `TZ=America/Los_Angeles` and `TZ=Asia/Tokyo`
 * in front of the command and it must stay green, because the container's
 * zone (Europe/Berlin by default) is exactly what used to stand in for the
 * family's.
 *
 * "The board" below means what the calendar page stores for an all-day
 * event made on a screen in the family's zone: local midnight of the first
 * day to 23:59:59.999 of the last (calendar/page.tsx, startOfDay/endOfDay).
 */

const ZONES = ["Europe/Berlin", "Europe/London", "America/New_York", "Asia/Tokyo", "Pacific/Auckland", "UTC"];

/** Single days, including each zone's DST change days in 2026. */
const DAYS = [
  "2026-12-05", // an ordinary Saturday
  "2026-03-29", // Europe springs forward
  "2026-10-25", // Europe falls back
  "2026-03-08", // the US springs forward
  "2026-11-01", // the US falls back
  "2026-04-05", // New Zealand falls back
  "2026-09-27", // New Zealand springs forward
  "2026-01-01",
  "2026-12-31",
];

/** Multi-day ranges, first and last day inclusive, each across a DST change somewhere. */
const RANGES: Array<[string, string]> = [
  ["2026-03-28", "2026-03-30"],
  ["2026-10-24", "2026-10-26"],
  ["2026-03-07", "2026-03-09"],
  ["2026-04-04", "2026-04-06"],
  ["2026-09-26", "2026-09-28"],
  ["2026-12-30", "2027-01-02"],
];

const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / 86_400_000;
const compact = (day: string) => day.replaceAll("-", "");

function boardAllDay(first: string, last: string, zone: string) {
  return {
    start_at: zonedWallTimeToUtc(dayNumber(first), 0, zone).toISOString(),
    end_at: zonedWallTimeToUtc(dayNumber(last), 86_400_000 - 1, zone).toISOString(),
  };
}

function dtLines(ics: string): string[] {
  return ics.split("\r\n").filter((l) => l.startsWith("DTSTART") || l.startsWith("DTEND"));
}

const CASES: Array<[string, string]> = [...DAYS.map((d): [string, string] => [d, d]), ...RANGES];

test.describe("an all-day event written from the board to Google", () => {
  for (const zone of ZONES) {
    test(`carries the family's dates in ${zone}`, () => {
      const wrong: string[] = [];
      for (const [first, last] of CASES) {
        const row = boardAllDay(first, last, zone);
        const start = googleEventStart(row.start_at, true, zone);
        const end = googleEventEnd(row.end_at, true, zone);
        const want = { start: first, end: addDays(last, 1) };
        if (start.date !== want.start || end.date !== want.end) {
          wrong.push(`${first}..${last}: sent ${start.date}..${end.date}, want ${want.start}..${want.end}`);
        }
      }
      expect(wrong).toEqual([]);
    });
  }

  test("a timed event names the family's zone, not Berlin", () => {
    for (const zone of ZONES) {
      const at = "2026-12-05T09:00:00.000Z";
      expect(googleEventStart(at, false, zone)).toMatchObject({ dateTime: at, timeZone: zone });
      expect(googleEventEnd(at, false, zone)).toMatchObject({ dateTime: at, timeZone: zone });
    }
  });

  test("an all-day edit clears the timed fields and a timed edit the date", () => {
    // events.patch merges: a stale `dateTime` beside a new `date` (or the
    // other way round) is refused, so switching kinds must clear the other.
    // The write-through's syncUpdatedCalendarEvent sends the same nulls.
    const allDay = forPatch(googleEventStart("2026-12-04T23:00:00.000Z", true, "Europe/Berlin"));
    expect(allDay).toEqual({ date: "2026-12-05", dateTime: null, timeZone: null });
    const timed = forPatch(googleEventStart("2026-12-05T09:00:00.000Z", false, "Europe/Berlin"));
    expect(timed).toEqual({ dateTime: "2026-12-05T09:00:00.000Z", timeZone: "Europe/Berlin", date: null });
  });
});

test.describe("an all-day event read back from Google", () => {
  for (const zone of ZONES) {
    test(`board → Google → board keeps the same days in ${zone}`, () => {
      const wrong: string[] = [];
      for (const [first, last] of CASES) {
        const row = boardAllDay(first, last, zone);
        const sentStart = googleEventStart(row.start_at, true, zone).date!;
        const sentEnd = googleEventEnd(row.end_at, true, zone).date!;
        const back = googleAllDayRow(sentStart, sentEnd, zone);
        const got = `${familyDateKey(new Date(back.startAt), zone)}..${familyDateKey(new Date(back.endAt), zone)}`;
        if (got !== `${first}..${last}`) wrong.push(`${first}..${last}: back as ${got}`);
        // And the outbound feed of the row the sync stored says the same.
        const ics = buildIcsCalendar(
          [{ id: "e", title: "x", description: null, location: null, start_at: back.startAt, end_at: back.endAt, all_day: true }],
          "x",
          zone,
        );
        const feed = dtLines(ics).join(" ");
        const want = `DTSTART;VALUE=DATE:${compact(first)} DTEND;VALUE=DATE:${compact(addDays(last, 1))}`;
        if (feed !== want) wrong.push(`${first}..${last}: feed ${feed}`);
      }
      expect(wrong).toEqual([]);
    });
  }

  test("keeps noon UTC wherever that is the same day, so no stored row moves", () => {
    for (const zone of ["Europe/Berlin", "Europe/London", "America/New_York", "Asia/Tokyo", "UTC"]) {
      expect(googleAllDayRow("2026-12-05", "2026-12-06", zone)).toEqual({
        startAt: "2026-12-05T12:00:00Z",
        endAt: "2026-12-05T12:00:00Z",
        // The days themselves, which the database keeps (#733).
        startsOn: "2026-12-05",
        endsOn: "2026-12-05",
      });
    }
  });
});

test.describe("CalDAV and the outbound feed in the family's zone", () => {
  for (const zone of ZONES) {
    test(`a board all-day event serialises to its own days in ${zone}`, () => {
      const wrong: string[] = [];
      for (const [first, last] of CASES) {
        const row = { id: "e", title: "Inset day", description: null, location: null, all_day: true, ...boardAllDay(first, last, zone) };
        const want = `DTSTART;VALUE=DATE:${compact(first)} DTEND;VALUE=DATE:${compact(addDays(last, 1))}`;
        const caldav = dtLines(buildCaldavCalendarObject(row, "u@x", zone)).join(" ");
        const feed = dtLines(buildIcsCalendar([row], "x", zone)).join(" ");
        if (caldav !== want) wrong.push(`caldav ${first}..${last}: ${caldav}`);
        if (feed !== want) wrong.push(`feed ${first}..${last}: ${feed}`);
      }
      expect(wrong).toEqual([]);
    });
  }

  test("no calendar write path takes the server's zone for the family's", () => {
    // The CalDAV route, the outbound feed and the write-through used
    // `process.env.TZ ?? "Europe/Berlin"`: a London family's all-day event
    // became two days on its CalDAV server, a Tokyo family's started a day
    // early. Each now asks familyTimeZone for the family it serves.
    for (const f of [
      "src/app/api/caldav/events/route.ts",
      "src/app/api/calendar/feed/route.ts",
      "src/app/api/google/events/route.ts",
      "src/lib/calendar-write-through.ts",
    ]) {
      const src = readFileSync(f, "utf8");
      expect(src, f).not.toMatch(/process\.env\.TZ/);
      expect(src, f).not.toMatch(/"Europe\/Berlin"/);
    }
    for (const f of ["src/app/api/caldav/events/route.ts", "src/app/api/calendar/feed/route.ts", "src/app/api/google/events/route.ts"]) {
      expect(readFileSync(f, "utf8"), f).toMatch(/await familyTimeZone\(/);
    }
    expect(readFileSync("src/lib/google-calendar-sync.ts", "utf8")).toMatch(/googleAllDayRow\(/);
  });
});
