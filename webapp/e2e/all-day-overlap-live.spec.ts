import { test, expect } from "@playwright/test";
import { hasServiceKey } from "./helpers/service-key";
import { createAdminClient } from "../src/lib/db/server";
import { overlapFilter } from "../src/lib/all-day";

/**
 * overlapFilter against PostgREST and PostgreSQL rather than a fake (#733):
 * PostgREST must accept the nested `and(...)` inside `or`, and an all-day
 * row must be found by its dates even where its stored instants say
 * otherwise. A row stored at 12:00 UTC (a subscription not yet rewritten) is
 * looked for with an instant window that contains that noon but belongs to
 * the next day -- the UTC+13 case, built in whatever zone the family has.
 *
 * Needs a stack, as e2e/event-search-live.spec.ts: KINBOARD_SERVICE_ROLE_KEY
 * and POSTGREST_URL. Skipped without them unless FAMILY_CODE says a stack is
 * there. Creates one calendar, `claude-all-day-live`, in the first family and
 * deletes it (and, by cascade, its events) afterwards.
 */

const HAS_STACK = hasServiceKey() && !!(process.env.POSTGREST_URL || process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL);
test.skip(!HAS_STACK && !process.env.FAMILY_CODE, "needs KINBOARD_SERVICE_ROLE_KEY and POSTGREST_URL for a running stack");
test.describe.configure({ mode: "serial" });

const CALENDAR_NAME = "claude-all-day-live";
let db: any;
let calendarId = "";
const ids: Record<string, string> = {};

async function removeCalendars() {
  const { error } = await db.from("calendars").delete().eq("name", CALENDAR_NAME);
  if (error) throw error;
}

test.beforeAll(async () => {
  db = createAdminClient();
  await removeCalendars();
  const { data: family, error: familyError } = await db.from("families").select("id").limit(1).single();
  if (familyError) throw familyError;
  const { data: calendar, error } = await db.from("calendars").insert({ family_id: family.id, name: CALENDAR_NAME }).select("id").single();
  if (error) throw error;
  calendarId = calendar.id;
  const rows = [
    // Written as an older image or a subscription before #733 wrote it: no
    // dates, 12:00 UTC. The trigger reads 2026-12-05 from that shape.
    { title: "noon", all_day: true, start_at: "2026-12-05T12:00:00Z", end_at: "2026-12-05T12:00:00Z" },
    // Written with its dates: the timestamps follow (migrations/121).
    { title: "dated", all_day: true, starts_on: "2026-12-05", ends_on: "2026-12-06", start_at: "2026-12-05T12:00:00Z", end_at: "2026-12-06T12:00:00Z" },
    { title: "timed", all_day: false, start_at: "2026-12-05T09:00:00Z", end_at: "2026-12-05T10:00:00Z" },
  ].map((row) => ({ calendar_id: calendarId, ...row }));
  const { data, error: insertError } = await db.from("events").insert(rows).select("id, title, starts_on, ends_on");
  if (insertError) throw insertError;
  for (const row of data) ids[row.title] = row.id;
  expect(data.find((r: { title: string }) => r.title === "noon")).toMatchObject({ starts_on: "2026-12-05", ends_on: "2026-12-05" });
});

test.afterAll(async () => {
  if (db) await removeCalendars();
});

async function found(range: { firstDay: string; lastDay: string; start: string; end: string }): Promise<string[]> {
  const { data, error } = await db.from("events").select("title").eq("calendar_id", calendarId).or(overlapFilter(range));
  if (error) throw error;
  return (data as { title: string }[]).map((r) => r.title).sort();
}

test("all-day rows by their dates, timed rows by their instants", async () => {
  // The 5th, with an instant window that is the 5th in UTC.
  expect(await found({ firstDay: "2026-12-05", lastDay: "2026-12-05", start: "2026-12-05T00:00:00Z", end: "2026-12-05T23:59:59.999Z" }))
    .toEqual(["dated", "noon", "timed"]);
  // The 6th, asked for with instants that still hold the 5th's 12:00 UTC --
  // the 6th's day at UTC+13 starts at 11:00 UTC on the 5th. Only the event
  // whose dates reach the 6th is on it.
  expect(await found({ firstDay: "2026-12-06", lastDay: "2026-12-06", start: "2026-12-05T11:00:00Z", end: "2026-12-06T10:59:59.999Z" }))
    .toEqual(["dated"]);
  // The 4th, with instants reaching into the 5th: no all-day row.
  expect(await found({ firstDay: "2026-12-04", lastDay: "2026-12-04", start: "2026-12-04T13:00:00Z", end: "2026-12-05T12:59:59.999Z" }))
    .toEqual(["timed"]);
});
