import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseIcsEvents } from "../src/lib/ics-fetcher";
import { googleAllDayRow } from "../src/lib/google-event-times";
import { parseEventInput, parseEventPatch } from "../src/lib/integration-event-input";
import { eventRowChanged } from "../src/lib/event-sync-write";
import { allDayColumns, allDayDays } from "../src/lib/all-day";
import { addDays } from "../src/lib/local-date";

/**
 * Every writer of an all-day event sets its days as dates (#733,
 * events.starts_on / ends_on): the ICS and CalDAV parse straight from
 * DTSTART/DTEND;VALUE=DATE, Google from its `date` values, the Integration
 * API from start_date/end_date, the board from the picked days. The database
 * then sets the timestamps (migrations/121, e2e/events-all-day-days-db.spec.ts).
 *
 * Run under any process zone: none of this may depend on it
 * (TZ=America/Los_Angeles and TZ=Asia/Tokyo were run too).
 */

const ZONES = ["Pacific/Auckland", "Pacific/Apia", "Pacific/Tongatapu", "Pacific/Honolulu", "Europe/Berlin", "Europe/London", "UTC"];
const RANGES: [string, string][] = [
  ["2026-12-05", "2026-12-05"],
  ["2026-07-05", "2026-07-05"],
  ["2026-03-29", "2026-03-29"],
  ["2026-10-25", "2026-10-25"],
  ["2026-04-05", "2026-04-05"],
  ["2026-09-27", "2026-09-27"],
  ["2026-03-28", "2026-03-30"],
  ["2026-12-31", "2027-01-02"],
];

const compact = (d: string) => d.replaceAll("-", "");
const WINDOW = { start: new Date("2025-01-01T00:00:00Z"), end: new Date("2028-01-01T00:00:00Z") };

function calendarText(...vevents: string[][]): string {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", ...vevents.flat(), "END:VCALENDAR"].join("\r\n");
}

test("the ICS and CalDAV parse gives an all-day event the feed's own dates", () => {
  const wrong: string[] = [];
  for (const [first, last] of RANGES) {
    const [event] = parseIcsEvents(calendarText([
      "BEGIN:VEVENT", `UID:${first}@test`, "DTSTAMP:20260101T000000Z",
      `DTSTART;VALUE=DATE:${compact(first)}`, `DTEND;VALUE=DATE:${compact(addDays(last, 1))}`,
      "SUMMARY:x", "END:VEVENT",
    ]), WINDOW);
    if (event.starts_on !== first || event.ends_on !== last) wrong.push(`${first}..${last}: ${event.starts_on}..${event.ends_on}`);
  }
  expect(wrong).toEqual([]);
});

test("each occurrence of a repeating all-day feed event carries its own date; timed events carry none", () => {
  const events = parseIcsEvents(calendarText([
    "BEGIN:VEVENT", "UID:weekly@test", "DTSTAMP:20260101T000000Z",
    "DTSTART;VALUE=DATE:20261203", "DTEND;VALUE=DATE:20261204", "RRULE:FREQ=WEEKLY;COUNT=3",
    "SUMMARY:bins", "END:VEVENT",
  ], [
    "BEGIN:VEVENT", "UID:timed@test", "DTSTAMP:20260101T000000Z",
    "DTSTART:20261205T090000Z", "DTEND:20261205T100000Z", "SUMMARY:timed", "END:VEVENT",
  ]), WINDOW);
  expect(events.filter((e) => e.all_day).map((e) => `${e.starts_on}..${e.ends_on}`).sort())
    .toEqual(["2026-12-03..2026-12-03", "2026-12-10..2026-12-10", "2026-12-17..2026-12-17"]);
  const timed = events.find((e) => !e.all_day)!;
  expect(timed.starts_on).toBeUndefined();
  expect(timed.ends_on).toBeUndefined();
});

test("Google's dates become the stored days in every zone; the exclusive end is stepped back", () => {
  const wrong: string[] = [];
  for (const zone of ZONES) {
    for (const [first, last] of RANGES) {
      const row = googleAllDayRow(first, addDays(last, 1), zone);
      if (row.startsOn !== first || row.endsOn !== last) wrong.push(`${zone} ${first}..${last}: ${row.startsOn}..${row.endsOn}`);
    }
  }
  expect(wrong).toEqual([]);
  // A malformed end on or before the start keeps one day.
  expect(googleAllDayRow("2026-12-05", "2026-12-05", "UTC")).toMatchObject({ startsOn: "2026-12-05", endsOn: "2026-12-05" });
});

test("the Integration API writes start_date/end_date as the days", () => {
  for (const zone of ZONES) {
    const parsed = parseEventInput(
      { title: "x", calendar_id: "00000000-0000-4000-8000-000000000000", all_day: true, start_date: "2026-12-05", end_date: "2026-12-07" },
      zone,
    );
    expect(parsed.ok && parsed.value).toMatchObject({ allDay: true, startsOn: "2026-12-05", endsOn: "2026-12-07" });
  }
});

test("an Integration API patch of one end keeps the other end's stored day, not one read back from an instant", () => {
  // A subscribed event in Tonga, stored before 121 at 12:00 UTC: read in the
  // family's zone that instant is the next day.
  const existing = { all_day: true, start_at: "2026-12-05T12:00:00Z", end_at: "2026-12-05T12:00:00Z", starts_on: "2026-12-05", ends_on: "2026-12-05" };
  const patch = parseEventPatch({ end_date: "2026-12-08" }, existing, "Pacific/Tongatapu");
  expect(patch.ok && patch.value.columns).toMatchObject({ starts_on: "2026-12-05", ends_on: "2026-12-08" });
  expect(patch.ok && patch.value.allDayDates).toEqual({ start: "2026-12-05", endExclusive: "2026-12-09" });
  const start = parseEventPatch({ start_date: "2026-12-03" }, existing, "Pacific/Tongatapu");
  expect(start.ok && start.value.columns).toMatchObject({ starts_on: "2026-12-03", ends_on: "2026-12-05" });
  // A title-only edit sends no days.
  const title = parseEventPatch({ title: "renamed" }, existing, "Pacific/Tongatapu");
  expect(title.ok && title.value.columns).toEqual({ title: "renamed" });
});

test("a sync compares an all-day row by its days, a timed row by its instants", () => {
  const stored = { start_at: "2026-12-04T11:00:00+00:00", end_at: "2026-12-05T10:59:59.999+00:00", all_day: true, starts_on: "2026-12-05", ends_on: "2026-12-05", title: "x" };
  const incoming = { start_at: "2026-12-05T12:00:00.000Z", end_at: "2026-12-05T12:00:00.000Z", all_day: true, starts_on: "2026-12-05", ends_on: "2026-12-05", title: "x" };
  expect(eventRowChanged(stored, incoming)).toBe(false);
  expect(eventRowChanged(stored, { ...incoming, starts_on: "2026-12-04" })).toBe(true);
  // A writer without dates (or a timed row) still compares instants.
  const timed = { start_at: "2026-12-05T09:00:00Z", end_at: "2026-12-05T10:00:00Z", all_day: false, starts_on: null, ends_on: null };
  expect(eventRowChanged(timed, { ...timed, start_at: "2026-12-05T09:30:00Z" })).toBe(true);
});

test("allDayColumns: the family's midnight to the end of the last day, and allDayDays reads the dates first", () => {
  expect(allDayColumns("2026-12-05", "2026-12-06", "Pacific/Auckland")).toEqual({
    all_day: true, starts_on: "2026-12-05", ends_on: "2026-12-06",
    start_at: "2026-12-04T11:00:00.000Z", end_at: "2026-12-06T10:59:59.999Z",
  });
  expect(allDayColumns("2026-03-29", "2026-03-29", "Europe/Berlin")).toMatchObject({
    start_at: "2026-03-28T23:00:00.000Z", end_at: "2026-03-29T21:59:59.999Z",
  });
  const row = { all_day: true, starts_on: "2026-12-05", ends_on: "2026-12-05", start_at: "2026-12-05T12:00:00Z", end_at: "2026-12-05T12:00:00Z" };
  expect(allDayDays(row, "Pacific/Apia")).toEqual({ first: "2026-12-05", last: "2026-12-05" });
  // Without dates: the database's shape rule.
  expect(allDayDays({ ...row, starts_on: null, ends_on: null }, "Pacific/Apia")).toEqual({ first: "2026-12-05", last: "2026-12-05" });
  const board = allDayColumns("2026-12-05", "2026-12-07", "Europe/Berlin");
  expect(allDayDays({ ...board, starts_on: null, ends_on: null }, "Europe/Berlin")).toEqual({ first: "2026-12-05", last: "2026-12-07" });
  expect(allDayDays({ ...row, all_day: false }, "UTC")).toBeNull();
});

test("every sync writes the days, and the board sends the picked ones", () => {
  const read = (p: string) => readFileSync(join(__dirname, "..", "src", p), "utf8");
  for (const file of ["lib/ics-sync.ts", "lib/caldav-sync.ts"]) {
    expect(read(file), file).toMatch(/starts_on: ev\.starts_on \?\? null,\s*ends_on: ev\.ends_on \?\? null/);
  }
  expect(read("lib/google-calendar-sync.ts")).toMatch(/starts_on: startsOn,\s*ends_on: endsOn/);
  const page = read("app/calendar/page.tsx");
  expect(page).toContain("starts_on: toLocalDateKey(newEvent.date), ends_on: toLocalDateKey(newEvent.endDate)");
  expect(page).toContain("starts_on: editForm.allDay ? toLocalDateKey(editForm.startDate) : null");
  expect(read("app/api/integration/v1/calendar/events/route.ts")).toContain("starts_on: event.startsOn, ends_on: event.endsOn");
});
