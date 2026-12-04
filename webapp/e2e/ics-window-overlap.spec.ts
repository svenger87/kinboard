import { test, expect } from "@playwright/test";
import { parseIcsEvents, icsSyncWindow } from "../src/lib/ics-fetcher";

/**
 * Two ways the sync window used to cut events that belong in it. Both go
 * through parseIcsEvents, which the ICS and the CalDAV sync share, and both
 * syncs delete every stored row the parse no longer returns — so an event
 * dropped here is an event removed from the family's calendar.
 *
 *   1. An event was kept only while its START lay inside the window (30 days
 *      back). Six weeks of summer holidays therefore vanished on day 31,
 *      while still running — and on a holidays calendar the school-day logic
 *      then reported school for the rest of the break.
 *   2. Each repeating event was cut at 200 occurrences, counted from the past
 *      edge of the window. With the 365-day range a Monday-to-Friday series
 *      ended in August instead of running to the far edge.
 */

const calendar = (...vevent: string[]) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//spec//EN",
    "BEGIN:VEVENT",
    "DTSTAMP:20260101T000000Z",
    ...vevent,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");

test.describe("an event that is still running stays in the window", () => {
  const holidays = calendar(
    "UID:sommerferien-2026@spec",
    "DTSTART;VALUE=DATE:20260702",
    "DTEND;VALUE=DATE:20260813",
    "SUMMARY:Sommerferien",
  );

  for (const today of ["2026-07-20", "2026-08-02", "2026-08-10", "2026-08-12"]) {
    test(`all-day, six weeks long, synced on ${today}`, () => {
      const events = parseIcsEvents(holidays, icsSyncWindow(new Date(`${today}T10:00:00Z`), 60));
      expect(events).toHaveLength(1);
      expect(events[0].uid).toBe("sommerferien-2026@spec");
      expect(events[0].start_at.slice(0, 10)).toBe("2026-07-02");
      expect(events[0].end_at.slice(0, 10)).toBe("2026-08-12");
    });
  }

  test("timed, started before the window, ends inside it", () => {
    const trip = calendar(
      "UID:trip@spec",
      "DTSTART:20260601T080000Z",
      "DTEND:20260720T180000Z",
      "SUMMARY:Trip",
    );
    const events = parseIcsEvents(trip, icsSyncWindow(new Date("2026-07-15T10:00:00Z"), 60));
    expect(events.map((e) => e.uid)).toEqual(["trip@spec"]);
  });

  test("an event that ended before the window is still left out", () => {
    const events = parseIcsEvents(holidays, icsSyncWindow(new Date("2026-09-20T10:00:00Z"), 60));
    expect(events).toHaveLength(0);
  });

  test("an event that starts after the window is still left out", () => {
    const events = parseIcsEvents(holidays, icsSyncWindow(new Date("2026-03-01T10:00:00Z"), 60));
    expect(events).toHaveLength(0);
  });

  test("a repeating event's occurrence that began before the window and is still running", () => {
    // Yearly, 45 days long: on day 35 its start is outside the 30-day history.
    const camp = calendar(
      "UID:camp@spec",
      "DTSTART;VALUE=DATE:20250701",
      "DTEND;VALUE=DATE:20250815",
      "RRULE:FREQ=YEARLY",
      "SUMMARY:Camp",
    );
    const events = parseIcsEvents(camp, icsSyncWindow(new Date("2026-08-05T10:00:00Z"), 60));
    expect(events).toHaveLength(1);
    expect(events[0].start_at.slice(0, 10)).toBe("2026-07-01");
  });
});

test.describe("a repeating event fills the whole window", () => {
  const weekdays = calendar(
    "UID:school@spec",
    "DTSTART:20260105T070000Z",
    "DTEND:20260105T120000Z",
    "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
    "SUMMARY:School",
  );
  const now = new Date("2026-12-04T10:00:00Z");

  for (const futureDays of [60, 180, 365]) {
    test(`Monday to Friday, ${futureDays} days ahead`, () => {
      const window = icsSyncWindow(now, futureDays);
      const events = parseIcsEvents(weekdays, window);
      const last = events.map((e) => e.start_at).sort().at(-1)!;
      // The last occurrence is within a weekend of the window's far edge.
      const gapDays = (window.end.getTime() - new Date(last).getTime()) / 86_400_000;
      expect(gapDays).toBeGreaterThanOrEqual(0);
      expect(gapDays).toBeLessThan(3);
    });
  }

  test("an hourly rule is bounded, not expanded without limit", () => {
    const hourly = calendar(
      "UID:hourly@spec",
      "DTSTART:20261101T000000Z",
      "DTEND:20261101T001000Z",
      "RRULE:FREQ=HOURLY",
      "SUMMARY:Hourly",
    );
    const events = parseIcsEvents(hourly, icsSyncWindow(now, 365));
    expect(events.length).toBeGreaterThan(0);
    expect(events.length).toBeLessThanOrEqual(2 * (30 + 365));
  });

  test("a rule the library cannot expand costs that event, not the calendar", () => {
    // FREQ=MINUTELY over a year exceeds the recurrence library's iteration
    // limit and makes it throw. That used to fail the whole parse.
    const mixed = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//spec//EN",
      "BEGIN:VEVENT",
      "DTSTAMP:20260101T000000Z",
      "UID:runaway@spec",
      "DTSTART:20261101T000000Z",
      "DTEND:20261101T000100Z",
      "RRULE:FREQ=MINUTELY",
      "SUMMARY:Runaway",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "DTSTAMP:20260101T000000Z",
      "UID:dentist@spec",
      "DTSTART:20261210T090000Z",
      "DTEND:20261210T100000Z",
      "SUMMARY:Dentist",
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].join("\r\n");
    const events = parseIcsEvents(mixed, icsSyncWindow(now, 365));
    expect(events.filter((e) => e.uid === "dentist@spec")).toHaveLength(1);
    expect(events.length).toBeLessThanOrEqual(1 + 2 * (30 + 365));
  });
});
