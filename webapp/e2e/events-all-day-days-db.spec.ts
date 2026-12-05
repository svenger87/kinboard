import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import {
  acquireWholeDatabase,
  releaseWholeDatabase,
  dbContainer,
  SKIP_WITHOUT_DATABASE,
} from "./whole-database";
import { parseIcsEvents } from "../src/lib/ics-fetcher";
import { googleAllDayRow } from "../src/lib/google-event-times";
import { parseEventInput, zonedWallTimeToUtc } from "../src/lib/integration-event-input";
import { occurrences, parseRepeatRule, dayFromKey } from "../src/lib/event-repeat";
import { addDays } from "../src/lib/local-date";
import { lastDayCovered, localDayString } from "../src/lib/school-day-rule";
import { allDayColumns } from "../src/lib/all-day";
import { eventRowChanged, syncedColumns } from "../src/lib/event-sync-write";

/**
 * migrations/120_events_all_day_days.sql against a real database (#733): an
 * all-day event's first and last day as dates (events.starts_on / ends_on),
 * filled by a trigger from the timestamps whenever a write leaves them out --
 * an older image during an update, and every writer until it sets them
 * itself -- and backfilled for the rows from before.
 *
 * The rows are built by the writers' own code where it can run here (the ICS
 * parse, Google's googleAllDayRow, the Integration API's parseEventInput, a
 * repeating series' occurrences) and by the board's rule otherwise (the
 * device's startOfDay / endOfDay), in the zones at and beyond the date line
 * where 12:00 UTC is not the day, and on DST change days.
 */

function psql(sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-v", "ON_ERROR_STOP=1"],
    { encoding: "utf8", input: sql },
  ).trim();
}

function psqlError(sql: string): string {
  try {
    psql(sql);
    return "";
  } catch (err) {
    return String((err as { stderr?: string }).stderr ?? (err as Error).message);
  }
}

// Applied once per worker, for a database that predates it; a deadlock with
// the app's own queries is retried -- the file is idempotent. 065 and 066
// first: the trigger reads the family's zone through family_time_zone().
let migrated = false;
function applyMigration(force = false): void {
  if (migrated && !force) return;
  // 121 replaces 120's trigger body, so it always comes after 120 again.
  const files = force
    ? ["migrations/120_events_all_day_days.sql", "migrations/121_events_all_day_times.sql"]
    : ["migrations/065_instance_settings.sql", "migrations/066_todo_turns.sql",
       "migrations/120_events_all_day_days.sql", "migrations/121_events_all_day_times.sql"];
  for (const file of files) {
    for (let attempt = 1; ; attempt++) {
      try {
        execFileSync("bash", ["-c",
          `docker exec -i ${dbContainer()} psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 < webapp/docker/${file}`],
          { cwd: process.cwd().replace(/\/webapp$/, ""), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        break;
      } catch (err) {
        if (attempt >= 3 || !String((err as Error).message).includes("deadlock detected")) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
      }
    }
  }
  migrated = true;
}

test.skip(SKIP_WITHOUT_DATABASE, "no database container reachable, and no FAMILY_CODE promising a stack");
test.beforeEach(acquireWholeDatabase);
test.afterEach(releaseWholeDatabase);

const families: string[] = [];
const calendars = new Map<string, string>();

/** A family in `zone` with one calendar; one per zone, reused. */
function calendarIn(zone: string): string {
  applyMigration();
  const known = calendars.get(zone);
  if (known) return known;
  const family = psql(`INSERT INTO families (name, join_code) VALUES ('all-day-days-test', 'AD' || upper(substr(md5(random()::text), 1, 8))) RETURNING id;`);
  families.push(family);
  psql(`INSERT INTO settings (family_id, key, value) VALUES ('${family}', 'timezone', '${JSON.stringify(zone)}');`);
  const calendar = psql(`INSERT INTO calendars (family_id, name, color) VALUES ('${family}', 'all-day-days', '#123456') RETURNING id;`);
  calendars.set(zone, calendar);
  return calendar;
}

test.afterAll(async () => {
  await acquireWholeDatabase();
  try {
    for (const id of families) {
      psql(`BEGIN; SELECT set_config('kinboard.hard_delete', 'on', true); DELETE FROM families WHERE id = '${id}'; COMMIT;`);
    }
  } finally {
    releaseWholeDatabase();
  }
});

// ── the rows each writer stores ────────────────────────────────────────────

const DAY_MS = 86_400_000;
const dayNum = (key: string) => Date.parse(`${key}T00:00:00Z`) / DAY_MS;

/** The board: the device's startOfDay(first) and endOfDay(last). */
function boardRow(first: string, last: string, deviceZone: string) {
  return {
    start: zonedWallTimeToUtc(dayNum(first), 0, deviceZone).toISOString(),
    end: zonedWallTimeToUtc(dayNum(last), DAY_MS - 1, deviceZone).toISOString(),
  };
}

function integrationRow(first: string, last: string, zone: string) {
  const parsed = parseEventInput(
    { title: "x", calendar_id: "00000000-0000-4000-8000-000000000000", all_day: true, start_date: first, end_date: last },
    zone,
  );
  if (!parsed.ok) throw new Error(parsed.error);
  return { start: parsed.value.startAt!, end: parsed.value.endAt! };
}

function icsRow(first: string, last: string) {
  const compact = (d: string) => d.replaceAll("-", "");
  const text = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN",
    "BEGIN:VEVENT", "UID:all-day-days@test", "DTSTAMP:20260101T000000Z",
    `DTSTART;VALUE=DATE:${compact(first)}`, `DTEND;VALUE=DATE:${compact(addDays(last, 1))}`,
    "SUMMARY:x", "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  const [event] = parseIcsEvents(text, { start: new Date("2025-01-01T00:00:00Z"), end: new Date("2028-01-01T00:00:00Z") });
  if (!event?.all_day) throw new Error("the ICS parse did not return an all-day event");
  return { start: event.start_at, end: event.end_at };
}

function googleRow(first: string, last: string, zone: string) {
  const { startAt, endAt } = googleAllDayRow(first, addDays(last, 1), zone);
  return { start: startAt, end: endAt };
}

/** A daily series made on the board in `zone`, its occurrence on `first`. */
function seriesRow(first: string, last: string, zone: string) {
  const firstRow = boardRow(first, last, zone);
  const [occurrence] = occurrences({
    first: { start: new Date(firstRow.start), end: new Date(firstRow.end) },
    allDay: true,
    rule: parseRepeatRule("FREQ=DAILY")!,
    timeZone: zone,
    fromDay: dayFromKey(first)!,
    toDay: dayFromKey(first)!,
  });
  return { start: occurrence.start.toISOString(), end: occurrence.end.toISOString() };
}

const ZONES = [
  "Pacific/Auckland", // +13 in summer, +12 in winter
  "Pacific/Apia", // +13
  "Pacific/Tongatapu", // +13
  "Pacific/Honolulu", // -10
  "Europe/Berlin",
  "Europe/London",
  "America/New_York",
  "UTC",
];

const RANGES: [string, string][] = [
  ["2026-12-05", "2026-12-05"], // Auckland summer
  ["2026-07-05", "2026-07-05"], // Auckland winter
  ["2026-03-29", "2026-03-29"], // Europe springs forward
  ["2026-10-25", "2026-10-25"], // Europe falls back
  ["2026-04-05", "2026-04-05"], // New Zealand falls back
  ["2026-09-27", "2026-09-27"], // New Zealand springs forward
  ["2026-03-08", "2026-03-08"], // US springs forward
  ["2026-11-01", "2026-11-01"], // US falls back
  ["2026-03-28", "2026-03-30"], // across Europe's change
  ["2026-09-26", "2026-09-28"], // across New Zealand's change
  ["2026-10-31", "2026-11-02"], // across the US change
  ["2026-12-31", "2027-01-02"], // across the year
  ["2026-07-01", "2026-08-12"], // six weeks of holidays
];

interface Case { label: string; zone: string; first: string; last: string; start: string; end: string }

function cases(): Case[] {
  const out: Case[] = [];
  for (const zone of ZONES) {
    for (const [first, last] of RANGES) {
      const forms: [string, { start: string; end: string }][] = [
        ["board", boardRow(first, last, zone)],
        ["integration", integrationRow(first, last, zone)],
        ["ics", icsRow(first, last)],
        ["google", googleRow(first, last, zone)],
        ["series", seriesRow(first, last, zone)],
      ];
      for (const [form, row] of forms) out.push({ label: `${form} ${zone} ${first}..${last}`, zone, first, last, ...row });
    }
  }
  return out;
}

/** Inserts the rows with timestamps only, as an older image writes them; returns their ids in order. */
function insertOldShape(rows: Case[]): string[] {
  const values = rows
    .map((r) => `('${calendarIn(r.zone)}', ${sqlText(r.label)}, '${r.start}', '${r.end}', true)`)
    .join(",\n");
  return psql(`INSERT INTO events (calendar_id, title, start_at, end_at, all_day) VALUES ${values} RETURNING id;`).split("\n");
}

const sqlText = (s: string) => `'${s.replaceAll("'", "''")}'`;

function daysOf(ids: string[]): Map<string, { first: string; last: string; start: string; updated: string }> {
  const out = new Map<string, { first: string; last: string; start: string; updated: string }>();
  const rows = psql(`SELECT id, starts_on, ends_on, to_char(start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), updated_at FROM events WHERE id IN (${ids.map((id) => `'${id}'`).join(",")});`);
  for (const line of rows.split("\n")) {
    const [id, first, last, start, updated] = line.split("|");
    out.set(id, { first, last, start, updated });
  }
  return out;
}

function wrongDays(rows: Case[], ids: string[]): string[] {
  const stored = daysOf(ids);
  return rows.flatMap((r, i) => {
    const got = stored.get(ids[i]);
    return got?.first === r.first && got?.last === r.last ? [] : [`${r.label}: got ${got?.first}..${got?.last}`];
  });
}

// ── the tests ───────────────────────────────────────────────────────────────

test("an all-day row written without dates gets its days, from every writer, in every zone", () => {
  const rows = cases();
  const ids = insertOldShape(rows);
  expect(rows.length).toBe(ZONES.length * RANGES.length * 5);
  expect(wrongDays(rows, ids)).toEqual([]);
});

test("the timestamps alone put subscribed events a day late beyond UTC+12; the dates do not", () => {
  // What every reader did before: the family-zone day of start_at, and of
  // the last instant before end_at (lib/school-day-rule.ts).
  const rows = cases().filter((r) => r.label.startsWith("ics "));
  const byTimestamp = rows.filter((r) =>
    localDayString(new Date(r.start), r.zone) !== r.first || lastDayCovered({ start_at: r.start, end_at: r.end }, r.zone) !== r.last);
  const lateZones = [...new Set(byTimestamp.map((r) => r.zone))].sort();
  expect(lateZones).toEqual(["Pacific/Apia", "Pacific/Auckland", "Pacific/Tongatapu"]);
  const ids = insertOldShape(byTimestamp);
  expect(wrongDays(byTimestamp, ids)).toEqual([]);
});

test("a board row from a device in another zone than the family's keeps the device's day", () => {
  const pairs: [string, string][] = [
    ["Europe/Berlin", "America/New_York"],
    ["Europe/Berlin", "Asia/Tokyo"],
    ["Pacific/Auckland", "Pacific/Tongatapu"],
    ["Pacific/Honolulu", "America/Los_Angeles"],
    ["UTC", "Asia/Kolkata"],
  ];
  const rows: Case[] = pairs.flatMap(([family, device]) =>
    RANGES.map(([first, last]) => ({ label: `board ${family} from ${device} ${first}..${last}`, zone: family, first, last, ...boardRow(first, last, device) })));
  const ids = insertOldShape(rows);
  expect(wrongDays(rows, ids)).toEqual([]);
});

test("rows from before the migration are backfilled to the right day, and a second run changes nothing", () => {
  const rows = [
    ...cases(),
    // Imports from before allDayEndAnchor: the server's midnight to the next.
    ...["Europe/Berlin", "Europe/London", "America/New_York", "Pacific/Honolulu", "UTC", "Pacific/Apia"].flatMap((zone) =>
      RANGES.map(([first, last]) => ({
        label: `legacy-exclusive ${zone} ${first}..${last}`, zone, first, last,
        start: zonedWallTimeToUtc(dayNum(first), 0, zone).toISOString(),
        end: zonedWallTimeToUtc(dayNum(last) + 1, 0, zone).toISOString(),
      }))),
  ];
  const ids = insertOldShape(rows);
  const list = ids.map((id) => `'${id}'`).join(",");
  // Back to the state before 120: no dates, no CHECK. Then 120 again.
  psql(`BEGIN;
    ALTER TABLE events DROP CONSTRAINT events_all_day_days_check;
    ALTER TABLE events DISABLE TRIGGER events_all_day_days;
    UPDATE events SET starts_on = NULL, ends_on = NULL WHERE id IN (${list});
    ALTER TABLE events ENABLE TRIGGER events_all_day_days;
  COMMIT;`);
  expect(psql(`SELECT count(*) FROM events WHERE id IN (${list}) AND starts_on IS NULL;`)).toBe(String(ids.length));
  applyMigration(true);
  expect(wrongDays(rows, ids)).toEqual([]);
  expect(psql(`SELECT count(*) FROM pg_constraint WHERE conname = 'events_all_day_days_check';`)).toBe("1");

  // The dry run sees each writer's shape.
  const kinds = psql(`SELECT d.kind, count(*) FROM events e JOIN calendars c ON c.id = e.calendar_id,
      LATERAL event_all_day_days(e.start_at, e.end_at, family_time_zone(c.family_id)) d
    WHERE e.id IN (${list}) GROUP BY 1 ORDER BY 1;`);
  expect(kinds).not.toContain("unclassified");
  expect(kinds).toMatch(/^family_noon\|\d+$/m);
  expect(kinds).toMatch(/^noon_utc\|\d+$/m);
  expect(kinds).toMatch(/^whole_days\|\d+$/m);

  // Idempotent: nothing written the second time (updated_at would move).
  const before = daysOf(ids);
  applyMigration(true);
  expect(daysOf(ids)).toEqual(before);
});

test("an older image moving an event re-derives its days; a write that sets them keeps them", () => {
  const calendar = calendarIn("Pacific/Auckland");
  const first = boardRow("2026-12-05", "2026-12-05", "Pacific/Auckland");
  const id = psql(`INSERT INTO events (calendar_id, title, start_at, end_at, all_day) VALUES ('${calendar}', 'move', '${first.start}', '${first.end}', true) RETURNING id;`);
  expect(daysOf([id]).get(id)).toMatchObject({ first: "2026-12-05", last: "2026-12-05" });

  // An older image's edit: new timestamps, the dates untouched.
  const moved = boardRow("2026-12-08", "2026-12-09", "Pacific/Auckland");
  psql(`UPDATE events SET start_at = '${moved.start}', end_at = '${moved.end}' WHERE id = '${id}';`);
  expect(daysOf([id]).get(id)).toMatchObject({ first: "2026-12-08", last: "2026-12-09" });

  // A title change leaves them be.
  psql(`UPDATE events SET title = 'renamed' WHERE id = '${id}';`);
  expect(daysOf([id]).get(id)).toMatchObject({ first: "2026-12-08", last: "2026-12-09" });

  // A writer that sets the dates: kept, as given, and (121) the timestamps
  // follow them -- Auckland's midnight in December is 11:00 UTC the day before.
  psql(`UPDATE events SET starts_on = '2026-12-20', ends_on = '2026-12-21' WHERE id = '${id}';`);
  expect(daysOf([id]).get(id)).toMatchObject({ first: "2026-12-20", last: "2026-12-21", start: "2026-12-19T11:00:00.000Z" });
  const given = psql(`INSERT INTO events (calendar_id, title, start_at, end_at, all_day, starts_on, ends_on)
    VALUES ('${calendar}', 'given', '2026-12-04T12:00:00Z', '2026-12-04T12:00:00Z', true, '2026-12-04', '2026-12-04') RETURNING id;`);
  expect(daysOf([given]).get(given)).toMatchObject({ first: "2026-12-04", last: "2026-12-04", start: "2026-12-03T11:00:00.000Z" });
});

test("timed events carry no dates and keep their times", () => {
  const calendar = calendarIn("Europe/Berlin");
  const id = psql(`INSERT INTO events (calendar_id, title, start_at, end_at, all_day, starts_on, ends_on)
    VALUES ('${calendar}', 'timed', '2026-12-05T08:00:00Z', '2026-12-07T09:30:00Z', false, '2026-12-05', '2026-12-07') RETURNING id;`);
  expect(psql(`SELECT starts_on IS NULL AND ends_on IS NULL, start_at = '2026-12-05T08:00:00Z' AND end_at = '2026-12-07T09:30:00Z' FROM events WHERE id = '${id}';`)).toBe("t|t");
  const nullFlag = psql(`INSERT INTO events (calendar_id, title, start_at, end_at, all_day) VALUES ('${calendar}', 'null flag', '2026-12-05T08:00:00Z', '2026-12-05T09:00:00Z', NULL) RETURNING id;`);
  expect(psql(`SELECT starts_on IS NULL FROM events WHERE id = '${nullFlag}';`)).toBe("t");

  // All-day, then timed again: the dates go with it.
  psql(`UPDATE events SET all_day = true WHERE id = '${id}';`);
  expect(psql(`SELECT starts_on IS NOT NULL FROM events WHERE id = '${id}';`)).toBe("t");
  psql(`UPDATE events SET all_day = false WHERE id = '${id}';`);
  expect(psql(`SELECT starts_on IS NULL AND ends_on IS NULL FROM events WHERE id = '${id}';`)).toBe("t");
});

test("the CHECK refuses a last day before the first", () => {
  const calendar = calendarIn("UTC");
  const error = psqlError(`INSERT INTO events (calendar_id, title, start_at, end_at, all_day, starts_on, ends_on)
    VALUES ('${calendar}', 'inverted', '2026-12-05T12:00:00Z', '2026-12-05T12:00:00Z', true, '2026-12-06', '2026-12-05');`);
  expect(error).toContain("events_all_day_days_check");
});

test("the browser role's own writes get their dates, and it cannot call the functions", () => {
  const calendar = calendarIn("Pacific/Apia");
  const family = psql(`SELECT family_id FROM calendars WHERE id = '${calendar}';`);
  const ics = icsRow("2026-12-05", "2026-12-06");
  const out = psql(`BEGIN;
    SET LOCAL ROLE authenticated;
    SELECT set_config('request.jwt.claims', '{"role":"authenticated","family_id":"${family}"}', true) IS NOT NULL;
    INSERT INTO events (calendar_id, title, start_at, end_at, all_day) VALUES ('${calendar}', 'browser', '${ics.start}', '${ics.end}', true) RETURNING starts_on || '..' || ends_on;
  COMMIT;`);
  expect(out.split("\n").pop()).toBe("2026-12-05..2026-12-06");
  for (const call of ["event_all_day_days(now(), now(), 'UTC')", "family_time_zone(gen_random_uuid())"]) {
    const error = psqlError(`BEGIN; SET LOCAL ROLE authenticated; SELECT ${call}; COMMIT;`);
    expect(error).toContain("permission denied");
  }
  const grants = psql(`SELECT p.proname || ':' || array_to_string(ARRAY(SELECT a.rolname FROM aclexplode(p.proacl) x JOIN pg_roles a ON a.oid = x.grantee WHERE a.rolname IN ('anon', 'authenticated', 'service_role') ORDER BY 1), ',')
    FROM pg_proc p WHERE p.proname IN ('event_all_day_days', 'events_all_day_days') ORDER BY 1;`);
  expect(grants).toBe("event_all_day_days:service_role\nevents_all_day_days:service_role");
});

test("documented: a pre-anchor import written on a UTC+12 server reads one day early and two days long", () => {
  // Midnight to midnight in Auckland's winter is 12:00 UTC to 12:00 UTC, the
  // ICS shape. Every full sync since allDayEndAnchor has rewritten such rows;
  // this pins the known answer so changing it is a decision.
  const calendar = calendarIn("Pacific/Auckland");
  const start = zonedWallTimeToUtc(dayNum("2026-07-05"), 0, "Pacific/Auckland").toISOString();
  const end = zonedWallTimeToUtc(dayNum("2026-07-06"), 0, "Pacific/Auckland").toISOString();
  expect([start, end]).toEqual(["2026-07-04T12:00:00.000Z", "2026-07-05T12:00:00.000Z"]);
  const id = psql(`INSERT INTO events (calendar_id, title, start_at, end_at, all_day) VALUES ('${calendar}', 'legacy +12', '${start}', '${end}', true) RETURNING id;`);
  expect(daysOf([id]).get(id)).toMatchObject({ first: "2026-07-04", last: "2026-07-05" });
});

// ── 121: the timestamps follow the dates ───────────────────────────────────

test("written with its dates, an all-day row's timestamps are the family's midnight to the end of the last day -- the same instants as lib/all-day.ts", () => {
  // The writers send placeholders (any zone); the database sets the rule.
  const rows = cases().map((r) => ({ ...r, placeholder: allDayColumns(r.first, r.last, "UTC") }));
  const values = rows.map((r) =>
    `('${calendarIn(r.zone)}', ${sqlText(r.label)}, '${r.placeholder.start_at}', '${r.placeholder.end_at}', true, '${r.first}', '${r.last}')`).join(",\n");
  const ids = psql(`INSERT INTO events (calendar_id, title, start_at, end_at, all_day, starts_on, ends_on) VALUES ${values} RETURNING id;`).split("\n");
  expect(wrongDays(rows, ids)).toEqual([]);
  const stored = new Map(psql(`SELECT id, to_char(start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), to_char(end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    FROM events WHERE id IN (${ids.map((id) => `'${id}'`).join(",")});`).split("\n").map((l) => { const [id, a, b] = l.split("|"); return [id, `${a}|${b}`]; }));
  const disagree = rows.flatMap((r, i) => {
    const ts = allDayColumns(r.first, r.last, r.zone);
    return stored.get(ids[i]) === `${ts.start_at}|${ts.end_at}` ? [] : [`${r.label}: db ${stored.get(ids[i])}, ts ${ts.start_at}|${ts.end_at}`];
  });
  expect(disagree).toEqual([]);
});

test("a midnight the zone skips starts the day at its first instant, as zonedWallTimeToUtc does", () => {
  // Chile moves from 00:00 to 01:00 on 2026-09-06.
  const calendar = calendarIn("America/Santiago");
  const id = psql(`INSERT INTO events (calendar_id, title, start_at, end_at, all_day, starts_on, ends_on)
    VALUES ('${calendar}', 'skipped midnight', now(), now(), true, '2026-09-06', '2026-09-06') RETURNING id;`);
  const ts = allDayColumns("2026-09-06", "2026-09-06", "America/Santiago");
  expect(daysOf([id]).get(id)).toMatchObject({ first: "2026-09-06", last: "2026-09-06", start: ts.start_at });
  expect(ts.start_at).toBe("2026-09-06T04:00:00.000Z");
});

test("a family that changes its zone keeps its days; each event's timestamps follow on its next write", () => {
  const calendar = calendarIn("Europe/London");
  const family = psql(`SELECT family_id FROM calendars WHERE id = '${calendar}';`);
  const row = allDayColumns("2026-12-05", "2026-12-05", "Europe/London");
  const id = psql(`INSERT INTO events (calendar_id, title, start_at, end_at, all_day, starts_on, ends_on)
    VALUES ('${calendar}', 'moves zone', '${row.start_at}', '${row.end_at}', true, '2026-12-05', '2026-12-05') RETURNING id;`);
  expect(daysOf([id]).get(id)).toMatchObject({ start: "2026-12-05T00:00:00.000Z" });
  psql(`UPDATE settings SET value = '"Pacific/Tongatapu"' WHERE family_id = '${family}' AND key = 'timezone';`);
  try {
    // Untouched rows keep their instants until they are written.
    expect(daysOf([id]).get(id)).toMatchObject({ first: "2026-12-05", last: "2026-12-05", start: "2026-12-05T00:00:00.000Z" });
    psql(`UPDATE events SET title = 'renamed' WHERE id = '${id}';`);
    expect(daysOf([id]).get(id)).toMatchObject({ first: "2026-12-05", last: "2026-12-05", start: "2026-12-04T11:00:00.000Z" });
  } finally {
    psql(`UPDATE settings SET value = '"Europe/London"' WHERE family_id = '${family}' AND key = 'timezone';`);
  }
});

test("a sync that writes the same event again finds nothing to change", () => {
  // As lib/ics-sync.ts builds it: the feed's dates and its 12:00 UTC anchors,
  // which the database replaces with the family's midnight.
  const calendar = calendarIn("Pacific/Apia");
  const ics = icsRow("2026-12-05", "2026-12-06");
  const eventData = {
    calendar_id: calendar, google_event_id: "ics:all-day-days-sync", title: "synced",
    start_at: ics.start, end_at: ics.end, all_day: true, starts_on: "2026-12-05", ends_on: "2026-12-06",
  };
  psql(`INSERT INTO events (calendar_id, google_event_id, title, start_at, end_at, all_day, starts_on, ends_on)
    VALUES ('${calendar}', '${eventData.google_event_id}', 'synced', '${ics.start}', '${ics.end}', true, '2026-12-05', '2026-12-06');`);
  const columns = syncedColumns(eventData).split(", ");
  const line = psql(`SELECT json_build_object(${columns.map((c) => `'${c}', ${c}`).join(", ")}) FROM events
    WHERE calendar_id = '${calendar}' AND google_event_id = '${eventData.google_event_id}';`);
  const existing = JSON.parse(line) as Record<string, unknown>;
  expect(existing.start_at).not.toBe(ics.start); // the database moved the instants
  expect(eventRowChanged(existing, eventData)).toBe(false);
  expect(eventRowChanged(existing, { ...eventData, ends_on: "2026-12-07" })).toBe(true);
});
