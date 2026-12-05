import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { familyReminderSlot } from "../src/lib/family-time";
import { POST as birthdayReminders } from "../src/app/api/cron/birthday-reminders/route";
import { POST as mealPrepReminders } from "../src/app/api/cron/meal-prep-reminders/route";

/**
 * The birthday and meal-prep reminder jobs run once a day at a fixed UTC
 * hour for every family. "Today" and "tomorrow" are the family's, in the zone
 * set under Settings → Language, and the reminder is queued for 07:00
 * (birthdays) or 18:00 (meals) on the family's clock. A family without a zone
 * gets the server's (the container's TZ, else Europe/Berlin), as before.
 *
 * The routes run in process against a stand-in database, at a chosen
 * instant. Run this file with `TZ=America/Los_Angeles`, `TZ=Asia/Tokyo` and
 * without TZ: the process zone stands in for the server container, and no
 * result may depend on it except a family that has no zone of its own.
 */

const DB = "http://reminder-jobs-db.invalid";
const SECRET = "reminder-jobs-cron-secret";

const BERLIN = "c1a0de00-5e55-4000-8000-00000000be01";
const TOKYO = "c1a0de00-5e55-4000-8000-00000000a201";
const LA = "c1a0de00-5e55-4000-8000-00000000ca01";
const UNSET = "c1a0de00-5e55-4000-8000-00000000ee01";
const ZONES: Record<string, string> = { [BERLIN]: "Europe/Berlin", [TOKYO]: "Asia/Tokyo", [LA]: "America/Los_Angeles" };

/** The server's zone as the route sees it: the container's TZ, else Berlin. */
const SERVER_ZONE = process.env.TZ || "Europe/Berlin";

interface Birthday { id: string; family_id: string; name: string; date: string; notify_days_before: number | null }
interface MealEntry { id: string; date: string; meal_type: string; note: string | null; created_at: string; recipe: null; meal_plan: { id: string; family_id: string } }
interface Queued { family_id: string; notification_type: string; scheduled_for: string; title: string; related_entity_id: string; data: Record<string, string> }

let birthdays: Birthday[] = [];
let meals: MealEntry[] = [];
let queued: Queued[] = [];

const realFetch = globalThis.fetch;
const RealDate = Date;
const before: Record<string, string | undefined> = {};

function answer(input: RequestInfo | URL, init?: RequestInit): Response {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = (init?.method ?? "GET").toUpperCase();
  const table = url.pathname.split("/").filter(Boolean).pop() ?? "";
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const eq = (column: string) => url.searchParams.getAll(column).find((v) => v.startsWith("eq."))?.slice(3);
  if (method === "POST" && table === "scheduled_notifications") {
    const body = JSON.parse(String(init?.body));
    queued.push(...(Array.isArray(body) ? body : [body]));
    return new Response(null, { status: 201 });
  }
  if (method !== "GET") return new Response(null, { status: 204 });
  if (table === "settings") {
    const zone = ZONES[eq("family_id") ?? ""];
    return json(eq("key") === "timezone" && zone ? [{ value: zone }] : []);
  }
  if (table === "birthdays") return json(birthdays);
  if (table === "meal_plan_entries") {
    const dates = url.searchParams.getAll("date");
    const from = dates.find((d) => d.startsWith("gte."))?.slice(4);
    const to = dates.find((d) => d.startsWith("lte."))?.slice(4);
    const exact = dates.find((d) => d.startsWith("eq."))?.slice(3);
    return json(meals.filter((m) => (exact ? m.date === exact : (!from || m.date >= from) && (!to || m.date <= to))));
  }
  if (table === "scheduled_notifications") {
    const type = eq("notification_type");
    const entity = eq("related_entity_id");
    const family = eq("family_id");
    return json(
      queued
        .filter((q) => (!type || q.notification_type === type) && (!entity || q.related_entity_id === entity) && (!family || q.family_id === family))
        .map((q, i) => ({ id: `q${i}`, scheduled_for: q.scheduled_for })),
    );
  }
  return json([]);
}

/** Runs `fn` with `new Date()` and `Date.now()` reading `iso`. */
async function at<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  const fixed = RealDate.parse(iso);
  class FixedDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(fixed);
      else super(...(args as [string]));
    }
    static now() {
      return fixed;
    }
  }
  globalThis.Date = FixedDate as DateConstructor;
  try {
    return await fn();
  } finally {
    globalThis.Date = RealDate;
  }
}

const cron = (path: string) =>
  new NextRequest(`http://localhost/api/cron/${path}`, { method: "POST", headers: { authorization: `Bearer ${SECRET}` } });

test.beforeAll(() => {
  for (const k of ["POSTGREST_URL", "TIEDENWERK_SERVICE_ROLE_KEY", "CRON_SECRET"]) before[k] = process.env[k];
  process.env.POSTGREST_URL = DB;
  process.env.TIEDENWERK_SERVICE_ROLE_KEY ??= "reminder-jobs-key";
  process.env.CRON_SECRET = SECRET;
});
test.afterAll(() => {
  for (const [k, v] of Object.entries(before)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
test.beforeEach(() => {
  birthdays = [];
  meals = [];
  queued = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = String(input instanceof Request ? input.url : input);
    // Compare the origin, not a prefix: "http://reminder-jobs-db.invalid.example"
    // starts with DB too.
    const ours = URL.canParse(href) && new URL(href).origin === DB;
    return ours ? answer(input, init) : realFetch(input, init);
  }) as typeof fetch;
});
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

/** What was queued, as "family name @ scheduled_for", sorted. */
const summary = (rows: Queued[], label: (q: Queued) => string) => rows.map((q) => `${label(q)} @ ${q.scheduled_for}`).sort();
const family = (id: string) => ({ [BERLIN]: "berlin", [TOKYO]: "tokyo", [LA]: "la", [UNSET]: "unset" })[id] ?? id;

// ── the slot ────────────────────────────────────────────────────────────────

test.describe("familyReminderSlot", () => {
  const CASES: Array<[string, string, number, string, string]> = [
    // now, zone, hour, day, at
    ["2026-12-05T07:00:00Z", "Europe/Berlin", 7, "2026-12-05", "2026-12-05T07:00:00.000Z"], // 08:00 there: just passed, now
    ["2026-12-05T07:00:00Z", "Asia/Tokyo", 7, "2026-12-06", "2026-12-05T22:00:00.000Z"], // 16:00 there: 07:00 is 9 h gone, so tomorrow's
    ["2026-12-05T07:00:00Z", "America/Los_Angeles", 7, "2026-12-05", "2026-12-05T15:00:00.000Z"], // 23:00 the night before
    ["2026-12-05T18:00:00Z", "Europe/Berlin", 18, "2026-12-05", "2026-12-05T18:00:00.000Z"],
    ["2026-12-05T18:00:00Z", "Asia/Tokyo", 18, "2026-12-06", "2026-12-06T09:00:00.000Z"], // 03:00 there
    ["2026-12-05T18:00:00Z", "America/Los_Angeles", 18, "2026-12-05", "2026-12-06T02:00:00.000Z"], // 10:00 there
    ["2026-12-05T18:00:00Z", "Pacific/Auckland", 18, "2026-12-06", "2026-12-06T05:00:00.000Z"], // 07:00 there
    // DST change days: Europe 29 March, the US 8 March, New Zealand 5 April.
    ["2026-03-29T07:00:00Z", "Europe/Berlin", 7, "2026-03-29", "2026-03-29T07:00:00.000Z"], // 09:00 CEST
    ["2026-03-08T07:00:00Z", "America/Los_Angeles", 7, "2026-03-08", "2026-03-08T14:00:00.000Z"], // 07:00 PDT
    ["2026-04-04T18:00:00Z", "Pacific/Auckland", 18, "2026-04-05", "2026-04-05T06:00:00.000Z"], // 18:00 NZST
  ];
  for (const [now, zone, hour, day, atIso] of CASES) {
    test(`${now} in ${zone} at ${hour}:00 is ${day}`, () => {
      const slot = familyReminderSlot(new Date(now), zone, hour);
      expect(slot.day).toBe(day);
      expect(slot.at.toISOString()).toBe(atIso);
    });
  }

  test("advances by exactly one day per daily run, through every 2026 DST change", () => {
    const wrong: string[] = [];
    for (const zone of ["Europe/Berlin", "Asia/Tokyo", "America/Los_Angeles", "Pacific/Auckland", "UTC", "Asia/Kathmandu"]) {
      for (const hour of [7, 18]) {
        let previous: string | null = null;
        for (let d = 0; d < 365; d++) {
          const now = new Date(Date.UTC(2026, 0, 1 + d, hour));
          const { day, at } = familyReminderSlot(now, zone, hour);
          if (at.getTime() < now.getTime()) wrong.push(`${zone} ${now.toISOString()}: queued in the past`);
          if (new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(at) !== day) wrong.push(`${zone} ${now.toISOString()}: ${at.toISOString()} not on ${day}`);
          if (previous) {
            const step = (Date.parse(day) - Date.parse(previous)) / 86_400_000;
            if (step !== 1) wrong.push(`${zone} ${hour}:00 ${now.toISOString()}: ${previous} -> ${day}`);
          }
          previous = day;
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});

// ── birthdays ───────────────────────────────────────────────────────────────

test.describe("birthday reminders follow each family's day", () => {
  const bday = (id: string, familyId: string, date: string, days = 7): Birthday => ({ id, family_id: familyId, name: id, date, notify_days_before: days });

  test("the 07:00 UTC run: each family's own day, queued for 07:00 its time", async () => {
    // 07:00 UTC on 5 December: 08:00 in Berlin (07:00 just passed: today, now),
    // 16:00 in Tokyo (07:00 nine hours gone: the 6th, at 07:00 on the 6th),
    // 23:00 on the 4th in Los Angeles (the 5th, at 07:00 on the 5th).
    birthdays = [
      bday("berlin-12", BERLIN, "1990-12-12"),
      bday("berlin-11", BERLIN, "1990-12-11"),
      bday("tokyo-13", TOKYO, "1985-12-13"),
      bday("tokyo-12", TOKYO, "1985-12-12"),
      bday("la-12", LA, "2001-12-12"),
      bday("la-11", LA, "2001-12-11"),
    ];
    const res = await at("2026-12-05T07:00:00Z", () => birthdayReminders(cron("birthday-reminders")));
    expect(res.status).toBe(200);
    expect(summary(queued, (q) => q.related_entity_id)).toEqual([
      "berlin-12 @ 2026-12-05T07:00:00.000Z",
      "la-12 @ 2026-12-05T15:00:00.000Z",
      "tokyo-13 @ 2026-12-05T22:00:00.000Z",
    ]);
    expect(queued.every((q) => q.data.days_until === "7")).toBe(true);
  });

  test("a manual run late in the UTC day: Tokyo is already on its next day, Los Angeles is not", async () => {
    // 22:30 UTC on 5 December: 23:30 in Berlin, 07:30 on the 6th in Tokyo, 14:30 in Los Angeles.
    birthdays = [
      bday("berlin-13", BERLIN, "1990-12-13"),
      bday("tokyo-13", TOKYO, "1985-12-13"),
      bday("tokyo-12", TOKYO, "1985-12-12"),
      bday("la-12", LA, "2001-12-12"),
      bday("la-13", LA, "2001-12-13"),
    ];
    await at("2026-12-05T22:30:00Z", () => birthdayReminders(cron("birthday-reminders")));
    expect(summary(queued, (q) => q.related_entity_id)).toEqual([
      // Berlin's 07:00 on the 5th is 16.5 h gone: the reminder for the 6th, at 07:00 on the 6th.
      "berlin-13 @ 2026-12-06T06:00:00.000Z",
      // Los Angeles: 07:00 on the 5th is 7.5 h gone, so the 6th's, at 07:00 there.
      "la-13 @ 2026-12-06T15:00:00.000Z",
      "tokyo-13 @ 2026-12-05T22:30:00.000Z",
    ]);
  });

  test("a family without a zone uses the server's, as before", async () => {
    birthdays = ["11", "12", "13", "14"].map((d) => bday(`unset-${d}`, UNSET, `1990-12-${d}`));
    await at("2026-12-05T07:00:00Z", () => birthdayReminders(cron("birthday-reminders")));
    const slot = familyReminderSlot(new Date("2026-12-05T07:00:00Z"), SERVER_ZONE, 7);
    // Berlin and Los Angeles: the 5th, so the 12th; Tokyo: the 6th, so the 13th.
    expect(slot.day).toBe(SERVER_ZONE === "Asia/Tokyo" ? "2026-12-06" : "2026-12-05");
    expect(summary(queued, (q) => q.related_entity_id)).toEqual([`unset-${Number(slot.day.slice(8)) + 7} @ ${slot.at.toISOString()}`]);
  });

  test("a second run on the same family day queues nothing more, a run on the next day does", async () => {
    birthdays = [bday("la-12", LA, "2001-12-12"), bday("tokyo-13", TOKYO, "1985-12-13"), bday("berlin-12", BERLIN, "1990-12-12")];
    await at("2026-12-05T07:00:00Z", () => birthdayReminders(cron("birthday-reminders")));
    const again = await at("2026-12-05T09:00:00Z", () => birthdayReminders(cron("birthday-reminders")));
    expect(await again.json()).toMatchObject({ scheduled: 0, skipped: 3 });
    // The next day's run: each family is a day further on.
    birthdays.push(bday("la-13", LA, "2001-12-13"), bday("tokyo-14", TOKYO, "1985-12-14"), bday("berlin-13", BERLIN, "1990-12-13"));
    await at("2026-12-06T07:00:00Z", () => birthdayReminders(cron("birthday-reminders")));
    expect(summary(queued, (q) => q.related_entity_id)).toEqual([
      "berlin-12 @ 2026-12-05T07:00:00.000Z",
      "berlin-13 @ 2026-12-06T07:00:00.000Z",
      "la-12 @ 2026-12-05T15:00:00.000Z",
      "la-13 @ 2026-12-06T15:00:00.000Z",
      "tokyo-13 @ 2026-12-05T22:00:00.000Z",
      "tokyo-14 @ 2026-12-06T22:00:00.000Z",
    ]);
  });

  test("on the DST change days", async () => {
    birthdays = [bday("berlin-0405", BERLIN, "1990-04-05"), bday("la-0315", LA, "2001-03-15")];
    await at("2026-03-29T07:00:00Z", () => birthdayReminders(cron("birthday-reminders")));
    await at("2026-03-08T07:00:00Z", () => birthdayReminders(cron("birthday-reminders")));
    expect(summary(queued, (q) => q.related_entity_id)).toEqual([
      "berlin-0405 @ 2026-03-29T07:00:00.000Z",
      "la-0315 @ 2026-03-08T14:00:00.000Z",
    ]);
  });
});

// ── meal prep ───────────────────────────────────────────────────────────────

test.describe("meal-prep reminders follow each family's tomorrow", () => {
  let n = 0;
  const meal = (familyId: string, date: string, note: string): MealEntry => ({
    id: `m${n++}`, date, meal_type: "dinner", note, created_at: "2026-12-01T10:00:00Z", recipe: null,
    meal_plan: { id: `plan-${family(familyId)}`, family_id: familyId },
  });

  test("the 18:00 UTC run: each family's tomorrow, queued for 18:00 its time", async () => {
    // 18:00 UTC on 5 December: 19:00 in Berlin, 03:00 on the 6th in Tokyo, 10:00 in Los Angeles.
    meals = [
      meal(BERLIN, "2026-12-06", "berlin-6th"),
      meal(BERLIN, "2026-12-07", "berlin-7th"),
      meal(TOKYO, "2026-12-06", "tokyo-6th"),
      meal(TOKYO, "2026-12-07", "tokyo-7th"),
      meal(LA, "2026-12-05", "la-5th"),
      meal(LA, "2026-12-06", "la-6th"),
    ];
    const res = await at("2026-12-05T18:00:00Z", () => mealPrepReminders(cron("meal-prep-reminders")));
    expect(res.status).toBe(200);
    expect(summary(queued, (q) => `${family(q.family_id)} ${q.data.titles_json}`)).toEqual([
      'berlin ["berlin-6th"] @ 2026-12-05T18:00:00.000Z',
      // Tokyo's 18:00 on the 5th is nine hours gone: the 6th's evening, about the 7th.
      'la ["la-6th"] @ 2026-12-06T02:00:00.000Z',
      'tokyo ["tokyo-7th"] @ 2026-12-06T09:00:00.000Z',
    ]);
  });

  test("a family without a zone uses the server's, as before", async () => {
    meals = [meal(UNSET, "2026-12-06", "unset-6th"), meal(UNSET, "2026-12-07", "unset-7th"), meal(UNSET, "2026-12-05", "unset-5th")];
    await at("2026-12-05T18:00:00Z", () => mealPrepReminders(cron("meal-prep-reminders")));
    const slot = familyReminderSlot(new Date("2026-12-05T18:00:00Z"), SERVER_ZONE, 18);
    const tomorrow = new Date(Date.parse(`${slot.day}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    expect(summary(queued, (q) => q.data.titles_json)).toEqual([`["unset-${Number(tomorrow.slice(8))}th"] @ ${slot.at.toISOString()}`]);
  });

  test("a second run on the same family day queues nothing more", async () => {
    meals = [meal(TOKYO, "2026-12-07", "tokyo-7th"), meal(LA, "2026-12-06", "la-6th")];
    await at("2026-12-05T18:00:00Z", () => mealPrepReminders(cron("meal-prep-reminders")));
    const again = await at("2026-12-05T20:00:00Z", () => mealPrepReminders(cron("meal-prep-reminders")));
    expect(await again.json()).toMatchObject({ scheduled: 0, skipped: 2 });
    expect(queued).toHaveLength(2);
  });
});

test("neither job reads the server's zone directly", () => {
  for (const file of ["src/app/api/cron/birthday-reminders/route.ts", "src/app/api/cron/meal-prep-reminders/route.ts"]) {
    const source = readFileSync(file, "utf8");
    expect(source, file).not.toMatch(/process\.env\.TZ/);
    expect(source, file).toMatch(/familyTimeZone\(/);
  }
});
