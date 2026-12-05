import { test, expect } from "@playwright/test";
import { allDayColumns, allDayDays, eventLocalFirstDay, eventLocalRange, overlapFilter, overlapsRange } from "../src/lib/all-day";
import { toCalendarEvent } from "../src/lib/calendar-event";
import { eventsOverlapping as homeEventsOverlapping } from "../src/lib/home-data";
import { holidayCalendarBreaks } from "../src/lib/school-day-rule";
import { withoutDuplicateHolidays } from "../src/lib/holiday-entries";
import { buildVEventLines } from "../src/lib/ics-export";
import { buildCaldavCalendarObject } from "../src/lib/caldav-serialize";
import { parseIcsEvents } from "../src/lib/ics-fetcher";
import { googleAllDayRow, googleEventEnd, googleEventStart } from "../src/lib/google-event-times";
import { searchEvents, eventsOverlappingPage, type SearchDb } from "../src/lib/integration-event-search";
import { familyDateKey } from "../src/lib/family-time";
import { toLocalDateKey, addDays } from "../src/lib/local-date";

/**
 * Every reader puts an all-day event on its own dates (#733): the calendar
 * and Home on any screen, the week summary and search in the family's zone,
 * the outbound feed and CalDAV as DTSTART;VALUE=DATE, Google as `date`, the
 * school-day logic as a break. Table-driven over the zones the issue names,
 * and over each way a row is stored: written since migrations/121 (the
 * family's midnight), and a subscribed row not yet rewritten (12:00 UTC),
 * which is what put events a day late at UTC+12 and beyond.
 *
 * Run under TZ=America/Los_Angeles and TZ=Asia/Tokyo too: the screen-side
 * readers must give the event's dates in any process zone.
 */

const ZONES = [
  "Pacific/Auckland", "Pacific/Apia", "Pacific/Tongatapu", "Pacific/Honolulu",
  "Europe/Berlin", "Europe/London", "UTC",
];
// Auckland summer and winter, both changeover days in Berlin and London,
// Auckland's changeovers, a span over New Year.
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

type Stored = { all_day: true; starts_on: string; ends_on: string; start_at: string; end_at: string };

/** Each storage form an all-day row exists in, with its dates. */
function storedForms(first: string, last: string, zone: string): [string, Stored][] {
  return [
    ["family midnight (121)", allDayColumns(first, last, zone)],
    ["12:00 UTC (subscribed, not yet rewritten)", {
      all_day: true, starts_on: first, ends_on: last,
      start_at: `${first}T12:00:00.000Z`, end_at: `${last}T12:00:00.000Z`,
    }],
  ];
}

function* cases() {
  for (const zone of ZONES) for (const [first, last] of RANGES) for (const [form, row] of storedForms(first, last, zone)) {
    yield { zone, first, last, form, row, label: `${zone} ${form} ${first}..${last}` };
  }
}

test("calendar views, day panel and Home: the event is drawn on its dates on this screen", () => {
  const wrong: string[] = [];
  for (const c of cases()) {
    const ev = toCalendarEvent({ id: "e", calendar_id: "c", title: "x", ...c.row } as never, [], undefined);
    if (toLocalDateKey(ev.start) !== c.first || toLocalDateKey(ev.end) !== c.last) {
      wrong.push(`${c.label}: ${toLocalDateKey(ev.start)}..${toLocalDateKey(ev.end)}`);
    }
    if (eventLocalFirstDay(c.row, undefined) !== c.first) wrong.push(`${c.label}: first day ${eventLocalFirstDay(c.row, undefined)}`);
    // Home's window cut: on each covered local day, not on the day after.
    const dayStart = (d: string) => new Date(`${d}T00:00:00`);
    const dayEnd = (d: string) => new Date(`${d}T23:59:59.999`);
    if (homeEventsOverlapping([c.row], dayStart(c.first), dayEnd(c.first), undefined).length !== 1) wrong.push(`${c.label}: not on its first day`);
    if (homeEventsOverlapping([c.row], dayStart(addDays(c.last, 1)), dayEnd(addDays(c.last, 1)), undefined).length !== 0) wrong.push(`${c.label}: on the day after`);
    if (homeEventsOverlapping([c.row], dayStart(addDays(c.first, -1)), dayEnd(addDays(c.first, -1)), undefined).length !== 0) wrong.push(`${c.label}: on the day before`);
  }
  expect(wrong).toEqual([]);
});

test("a timed event still reads its instants", () => {
  const timed = { all_day: false, starts_on: null, ends_on: null, start_at: "2026-12-05T09:00:00.000Z", end_at: "2026-12-05T10:00:00.000Z" };
  expect(eventLocalRange(timed, undefined)).toEqual({ start: new Date(timed.start_at), end: new Date(timed.end_at) });
  expect(allDayDays(timed, "Pacific/Tongatapu")).toBeNull();
});

test("school-day logic: an all-day event on a holiday calendar closes school on its dates", () => {
  const wrong: string[] = [];
  for (const c of cases()) {
    const [b] = holidayCalendarBreaks([{ title: "Break", ...c.row }], c.zone);
    if (b.startsOn !== c.first || b.endsOn !== c.last) wrong.push(`${c.label}: ${b.startsOn}..${b.endsOn}`);
  }
  expect(wrong).toEqual([]);
});

test("a holiday already on a holiday calendar is not listed twice, on its date", () => {
  const row = { title: "Christmas Day", all_day: true, starts_on: "2026-12-25", ends_on: "2026-12-25", start_at: "2026-12-25T12:00:00.000Z", end_at: "2026-12-25T12:00:00.000Z", calendar: { is_holidays: true } };
  const entry = { id: "h", title: "Christmas Day", startKey: "2026-12-25", endKey: "2026-12-25", kind: "public" };
  expect(withoutDuplicateHolidays([entry] as never, [row] as never)).toEqual([]);
});

test("outbound feed and CalDAV: DTSTART;VALUE=DATE is the first date, DTEND the day after the last", () => {
  const wrong: string[] = [];
  const compact = (d: string) => d.replaceAll("-", "");
  for (const c of cases()) {
    const lines = buildVEventLines({ id: "e", title: "x", description: null, location: null, ...c.row }, "e@kinboard", "20261205T000000Z", c.zone);
    const start = lines.find((l) => l.startsWith("DTSTART"));
    const end = lines.find((l) => l.startsWith("DTEND"));
    if (start !== `DTSTART;VALUE=DATE:${compact(c.first)}` || end !== `DTEND;VALUE=DATE:${compact(addDays(c.last, 1))}`) {
      wrong.push(`${c.label}: ${start} ${end}`);
    }
  }
  expect(wrong).toEqual([]);
});

test("round trip board → CalDAV → board keeps the dates", () => {
  const wrong: string[] = [];
  for (const c of cases()) {
    const ics = buildCaldavCalendarObject({ id: "e", title: "x", description: null, location: null, ...c.row }, "rt@test", c.zone);
    const [back] = parseIcsEvents(ics, { start: new Date("2025-01-01T00:00:00Z"), end: new Date("2028-01-01T00:00:00Z") });
    if (back.starts_on !== c.first || back.ends_on !== c.last) wrong.push(`${c.label}: ${back.starts_on}..${back.ends_on}`);
  }
  expect(wrong).toEqual([]);
});

test("round trip board → Google → board keeps the dates", () => {
  const wrong: string[] = [];
  for (const c of cases()) {
    // What /api/google/events sends, from the row the board stored.
    const start = googleEventStart(c.row.start_at, true, c.zone, c.row.starts_on);
    const end = googleEventEnd(c.row.end_at, true, c.zone, c.row.ends_on);
    // What the next Google sync stores.
    const back = googleAllDayRow(start.date!, end.date!, c.zone);
    if (back.startsOn !== c.first || back.endsOn !== c.last) wrong.push(`${c.label}: sent ${start.date}..${end.date}, back ${back.startsOn}..${back.endsOn}`);
  }
  expect(wrong).toEqual([]);
});

/** A fake events table that applies `in`, `lt`, `gt`, `order` and `limit`, and refuses anything else. */
function fakeEvents(rows: Record<string, unknown>[]): SearchDb {
  return {
    from() {
      const ops: [string, string, unknown][] = [];
      let limit = Infinity;
      const chain = {
        select() { return chain; },
        in(c: string, v: unknown) { ops.push(["in", c, v]); return chain; },
        lt(c: string, v: unknown) { ops.push(["lt", c, v]); return chain; },
        gt(c: string, v: unknown) { ops.push(["gt", c, v]); return chain; },
        regexIMatch() { return chain; },
        order() { return chain; },
        limit(n: number) { limit = n; return chain; },
        then<T>(resolve: (v: { data: unknown[]; error: null }) => T) {
          const keep = (r: Record<string, unknown>) => ops.every(([op, c, v]) =>
            op === "in" ? (v as string[]).includes(r[c] as string)
              : op === "lt" ? Date.parse(r[c] as string) < Date.parse(v as string)
                : Date.parse(r[c] as string) > Date.parse(v as string));
          return Promise.resolve({ data: rows.filter(keep).slice(0, limit), error: null }).then(resolve);
        },
      };
      return chain;
    },
  } as unknown as SearchDb;
}

/** The family's day `day` in `zone` as the `[start, end)` instants the API is asked for. */
function familyDay(day: string, zone: string): { start: Date; end: Date } {
  const midnight = (d: string) => new Date(allDayColumns(d, d, zone).start_at);
  return { start: midnight(day), end: midnight(addDays(day, 1)) };
}

test("Integration API search and range read find an all-day event on its own days in the family's zone", async () => {
  const wrong: string[] = [];
  for (const c of cases()) {
    const db = fakeEvents([{ id: "e", calendar_id: "cal", title: "Holiday", description: null, location: null, person_id: null, ...c.row }]);
    for (const [day, want] of [[c.first, 1], [c.last, 1], [addDays(c.first, -1), 0], [addDays(c.last, 1), 0]] as const) {
      const w = familyDay(day, c.zone);
      const range = (await eventsOverlappingPage(db, ["cal"], w.start, w.end, c.zone)).events.length;
      const search = (await searchEvents(db, ["cal"], "Holiday", w.start, w.end, c.zone)).length;
      if (range !== want || search !== want) wrong.push(`${c.label} on ${day}: range ${range}, search ${search}, want ${want}`);
    }
  }
  expect(wrong).toEqual([]);
});

test("week summary and family summary: the day an all-day event is filed under is its date", () => {
  const wrong: string[] = [];
  for (const c of cases()) {
    // integration-week-summary.ts localDate, family/summary waste date.
    const day = allDayDays(c.row, c.zone)?.first ?? familyDateKey(new Date(c.row.start_at), c.zone);
    if (day !== c.first) wrong.push(`${c.label}: ${day}`);
    // family/summary events_today: overlap of today's days.
    const today = { firstDay: c.first, lastDay: c.first, ...familyDay(c.first, c.zone) };
    const after = { firstDay: addDays(c.last, 1), lastDay: addDays(c.last, 1), ...familyDay(addDays(c.last, 1), c.zone) };
    if (!overlapsRange(c.row, today, c.zone) || overlapsRange(c.row, after, c.zone)) wrong.push(`${c.label}: overlap`);
  }
  expect(wrong).toEqual([]);
});

test("overlapFilter: all-day rows by their dates, timed rows by their instants, nothing else accepted", () => {
  expect(overlapFilter({ firstDay: "2026-12-05", lastDay: "2026-12-11", start: "2026-12-04T23:00:00.000Z", end: "2026-12-11T22:59:59.999Z" })).toBe(
    "and(all_day.is.true,starts_on.lte.2026-12-11,ends_on.gte.2026-12-05)," +
    "and(all_day.not.is.true,start_at.lte.2026-12-11T22:59:59.999Z,end_at.gte.2026-12-04T23:00:00.000Z)",
  );
  expect(() => overlapFilter({ firstDay: "2026-12-05),id.not.is.null", lastDay: "2026-12-05", start: "2026-12-05T00:00:00Z", end: "2026-12-06T00:00:00Z" })).toThrow();
  expect(() => overlapFilter({ firstDay: "2026-12-05", lastDay: "2026-12-05", start: "x,y", end: "2026-12-06T00:00:00Z" })).toThrow();
});
