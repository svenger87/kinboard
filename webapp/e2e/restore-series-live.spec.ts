import { test, expect } from "@playwright/test";
import { hasServiceKey } from "./helpers/service-key";
import { allowNewFamilies, lanPeer } from "./helpers/test-peer";
import { NextRequest } from "next/server";
import { createAdminClient } from "../src/lib/db/server";
import { SESSION_COOKIE } from "../src/lib/session";
import { createSeries } from "../src/lib/event-series";
import { POST as createFamily } from "../src/app/api/session/create/route";
import { GET as exportBackup } from "../src/app/api/export/route";
import { POST as importBackup } from "../src/app/api/import/route";

/**
 * A backup of a family with a repeating event and a task with turns, made
 * by the real export and restored by the real import, against a real
 * database (#698).
 *
 * The export wrote each occurrence with its series_id but never the series,
 * so the import hit events_series_fkey, rolled back and answered 500. And the
 * task's last_completed_by and rotation were copied without remapping. This
 * makes a family through /api/session/create, gives it a weekly series
 * through the app's own createSeries (one occurrence then deleted, so the
 * series has a skipped day), and a task with turns; exports it; restores it;
 * and reads the restored rows back. A backup made before the fix (series_id
 * on the events, no event_series) must restore too, with the events let go
 * of their series and a warning saying so.
 *
 * Needs a stack (a service-role key and POSTGREST_URL, e.g. kbfresh on :3010
 * with `webapp/.env.local` exported); skipped without one. Every family it
 * makes is deleted again through delete_family, and its device by exact
 * hardware id.
 */

const HAS_STACK = hasServiceKey() && !!(process.env.POSTGREST_URL || process.env.SUPABASE_URL);
test.skip(!HAS_STACK, "needs a service-role key and POSTGREST_URL for a running stack");
test.describe.configure({ mode: "serial" });
allowNewFamilies();

const STAMP = Date.now();
const NAME = `claude-backup-${STAMP}`;
const made: string[] = [];
let db: any;
let source: { id: string; cookie: string; seriesId: string; occurrences: number; skippedDay: string };
let backup: any;

function req(path: string, init: { method?: string; body?: unknown; cookie?: string } = {}): NextRequest {
  return new NextRequest(`http://localhost:3000${path}`, {
    method: init.method ?? "GET",
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    headers: {
      "content-type": "application/json",
      ...lanPeer("10.95"),
      ...(init.cookie ? { cookie: `${SESSION_COOKIE}=${init.cookie}` } : {}),
    },
  });
}

async function restore(payload: unknown) {
  const res = await importBackup(req("/api/import", { method: "POST", body: payload }));
  const json = await res.json();
  if (json.family_id) made.push(json.family_id);
  return { status: res.status, json };
}

async function rows(table: string, column: string, value: unknown, select = "*") {
  const { data, error } = await db.from(table).select(select).eq(column, value);
  expect(error).toBeNull();
  return data as any[];
}

test.beforeAll(async () => {
  db = createAdminClient();
  const res = await createFamily(
    req("/api/session/create", { method: "POST", body: { familyName: NAME, deviceName: NAME, hardwareId: NAME } }),
  );
  const json = await res.json();
  if (json.family?.id) made.push(json.family.id);
  expect(res.status, JSON.stringify(json)).toBe(200);
  const familyId = json.family.id as string;
  const cookie = res.cookies.get(SESSION_COOKIE)?.value as string;
  expect(cookie).toBeTruthy();

  const { data: people, error: peopleError } = await db
    .from("people")
    .insert([
      { family_id: familyId, name: "claude-backup-anna", color: "#3b82f6" },
      { family_id: familyId, name: "claude-backup-ben", color: "#22c55e" },
    ])
    .select("id, name");
  expect(peopleError).toBeNull();
  const anna = people.find((p: any) => p.name === "claude-backup-anna").id;
  const ben = people.find((p: any) => p.name === "claude-backup-ben").id;

  const { data: calendar, error: calendarError } = await db
    .from("calendars")
    .insert({ family_id: familyId, name: "claude-backup-calendar", color: "#3b82f6" })
    .select("id")
    .single();
  expect(calendarError).toBeNull();

  const start = new Date(Date.now() + 86_400_000);
  start.setUTCHours(9, 0, 0, 0);
  const series = await createSeries(db, {
    familyId,
    calendarId: calendar.id,
    fields: { title: "claude-backup-swimming", location: null, personId: anna },
    timing: { start, end: new Date(start.getTime() + 3_600_000), allDay: false },
    rule: { freq: "weekly", interval: 1 },
    timeZone: "Europe/Berlin",
    now: new Date(),
  });
  expect(series.occurrences).toBeGreaterThan(2);

  // One occurrence deleted on its own: the series remembers the day.
  const occurrences = await rows("events", "series_id", series.id, "id, series_day");
  const second = occurrences.sort((a, b) => a.series_day.localeCompare(b.series_day))[1];
  const { error: deleteError } = await db.from("events").delete().eq("id", second.id);
  expect(deleteError).toBeNull();

  const { error: todoError } = await db.from("todos").insert({
    family_id: familyId,
    title: "claude-backup-bins",
    recurrence: "weekly",
    rotation_person_ids: [anna, ben],
    last_completed_by: anna,
    last_completed: new Date().toISOString(),
  });
  expect(todoError).toBeNull();

  source = { id: familyId, cookie, seriesId: series.id, occurrences: occurrences.length - 1, skippedDay: second.series_day };

  const exported = await exportBackup(req(`/api/export?family_id=${familyId}`, { cookie }));
  expect(exported.status).toBe(200);
  backup = await exported.json();
});

test.afterAll(async () => {
  if (!db) return;
  try {
    for (const id of made) await db.rpc("delete_family", { p_family_id: id });
  } finally {
    await db.from("devices").delete().eq("hardware_id", NAME);
  }
});

test("the export carries the series", async () => {
  expect(backup.data.events.filter((e: any) => e.series_id === source.seriesId)).toHaveLength(source.occurrences);
  expect(backup.data.event_series?.map((s: any) => s.id)).toEqual([source.seriesId]);
});

test("a family with a repeating event and a task with turns restores, series and turns intact", async () => {
  const { status, json } = await restore(backup);
  expect(status, JSON.stringify(json)).toBe(200);
  expect(json.warnings.filter((w: string) => w.startsWith("events:"))).toEqual([]);

  const restoredSeries = await rows("event_series", "family_id", json.family_id);
  expect(restoredSeries).toHaveLength(1);
  const series = restoredSeries[0];
  expect(series.id).not.toBe(source.seriesId);
  expect(series.skipped_days).toEqual([source.skippedDay]);

  const calendars = await rows("calendars", "family_id", json.family_id, "id");
  expect(series.calendar_id).toBe(calendars[0].id);
  const events = await rows("events", "calendar_id", calendars[0].id, "series_id, series_day, person_id");
  expect(events).toHaveLength(source.occurrences);
  expect(events.every((e) => e.series_id === series.id && e.series_day)).toBe(true);

  const people = await rows("people", "family_id", json.family_id, "id, name");
  const id = (name: string) => people.find((p) => p.name === name)!.id;
  expect(series.person_id).toBe(id("claude-backup-anna"));
  const [todo] = await rows("todos", "family_id", json.family_id, "last_completed_by, rotation_person_ids");
  expect(todo.last_completed_by).toBe(id("claude-backup-anna"));
  expect(todo.rotation_person_ids).toEqual([id("claude-backup-anna"), id("claude-backup-ben")]);
});

test("a backup made before the series were exported restores, its events let go of their series", async () => {
  const old = structuredClone(backup);
  delete old.data.event_series;
  const { status, json } = await restore(old);
  expect(status, JSON.stringify(json)).toBe(200);
  expect(json.warnings).toContainEqual(expect.stringContaining(`events: ${source.occurrences} occurrence(s)`));

  expect(await rows("event_series", "family_id", json.family_id)).toHaveLength(0);
  const calendars = await rows("calendars", "family_id", json.family_id, "id");
  const events = await rows("events", "calendar_id", calendars[0].id, "series_id, series_day, series_exception");
  expect(events).toHaveLength(source.occurrences);
  expect(events.every((e) => e.series_id === null && e.series_day === null && e.series_exception === false)).toBe(true);
});
