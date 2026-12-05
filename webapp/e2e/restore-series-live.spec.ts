import { test, expect } from "@playwright/test";
import { hasServiceKey } from "./helpers/service-key";
import { allowNewFamilies, lanPeer } from "./helpers/test-peer";
import { NextRequest } from "next/server";
import { createHash, randomBytes } from "node:crypto";
import { readFile, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { createAdminClient } from "../src/lib/db/server";
import { SESSION_COOKIE, createSession } from "../src/lib/session";
import { filesRoot, objectFile, putObject, removeObjects } from "../src/lib/files/store";
import { createSeries } from "../src/lib/event-series";
import { POST as createFamily } from "../src/app/api/session/create/route";
import { GET as exportBackup } from "../src/app/api/export/route";
import { POST as importBackup } from "../src/app/api/import/route";
import { GET as exportArchive } from "../src/app/api/export/archive/route";
import { POST as importArchive } from "../src/app/api/import/archive/route";
import { crc32 } from "node:zlib";
import { readZip, zipChunks, type ZipSource } from "../src/lib/backup/zip";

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
 * The same family also has a row in every table the backup gained with
 * #698 (rooms and their catalogue, media players, timers, context rules,
 * messages, contact tombstones, a layout with a per-child widget and the
 * default layouts naming it, the task log and turns) and two uploaded photos,
 * one small and one of several MB, as files in FILES_DIR. Restored by a
 * caller signed in to it, every table comes back with as many rows as it
 * had, and every photo file with the same bytes under the new family; a
 * restore not signed in to the family, which still exists here, leaves the
 * photos out and says so. A backup from before those tables were exported
 * restores without them.
 *
 * Needs a stack (a service-role key and POSTGREST_URL, e.g. kbfresh on :3010
 * with `webapp/.env.local` exported); skipped without one, and the photo
 * checks without FILES_DIR. Every family it makes is deleted again through
 * delete_family, its devices by exact hardware id, and every photo file it
 * wrote or a restore linked, by key.
 */

const HAS_STACK = hasServiceKey() && !!(process.env.POSTGREST_URL || process.env.SUPABASE_URL);
test.skip(!HAS_STACK, "needs a service-role key and POSTGREST_URL for a running stack");
test.describe.configure({ mode: "serial" });
allowNewFamilies();

const STAMP = Date.now();
const NAME = `claude-backup-${STAMP}`;
const RESTORED_DEVICE = `${NAME}-restored`;
const OTHER_DEVICE = `${NAME}-other`;
const made: string[] = [];
const photoKeys: string[] = [];
const ROOT = filesRoot();
let db: any;
let source: { id: string; cookie: string; seriesId: string; occurrences: number; skippedDay: string };
let backup: any;
const NEW_TABLES = [
  "todo_occurrences",
  "todo_events",
  "rooms",
  "catalogue_items",
  "media_players",
  "timers",
  "context_rules",
  "messages",
  "birthday_contact_tombstones",
  "layouts",
  "family_photos",
] as const;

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

// The restore meter (twelve a minute for the server) is in-process and
// counts on Date.now; this spec restores more often than that, so each
// restore happens a minute after the one before.
const realNow = Date.now;
let clockShift = 0;
function aMinuteLater() {
  clockShift += 61_000;
  Date.now = () => realNow() + clockShift;
}
test.afterAll(() => {
  Date.now = realNow;
});

async function restore(payload: unknown, cookie?: string) {
  aMinuteLater();
  const res = await importBackup(req("/api/import", { method: "POST", body: payload, cookie }));
  const json = await res.json();
  if (json.family_id) made.push(json.family_id);
  return { status: res.status, json };
}

async function rows(table: string, column: string, value: unknown, select = "*") {
  const { data, error } = await db.from(table).select(select).eq(column, value);
  expect(error).toBeNull();
  return data as any[];
}

async function insert(table: string, values: Record<string, unknown> | Record<string, unknown>[]) {
  const { data, error } = await db.from(table).insert(values).select();
  expect(error, `${table}: ${error?.message}`).toBeNull();
  return data as any[];
}

const sha256 = async (key: string) =>
  createHash("sha256").update(await readFile(objectFile("family-photos", key, ROOT!)!)).digest("hex");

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

  // A row in every table the backup gained with #698.
  const [todo] = await rows("todos", "family_id", familyId, "id");
  await insert("todo_occurrences", [
    { family_id: familyId, todo_id: todo.id, day: "2026-11-02", person_id: anna, status: "done", completed_at: "2026-11-02T17:00:00Z", completed_by: anna },
    { family_id: familyId, todo_id: todo.id, day: "2026-11-09", person_id: ben, status: "missed" },
  ]);
  await insert("todo_events", {
    family_id: familyId, todo_id: todo.id, kind: "completed", person_id: anna, day: "2026-11-02",
    at: "2026-11-02T17:00:00Z", detail: { title: "claude-backup-bins", source: "device" },
  });
  const [room] = await insert("rooms", { family_id: familyId, name: "claude-backup-kitchen", position: 0 });
  await insert("catalogue_items", { family_id: familyId, kind: "ha_entity", entity_id: "light.claude_backup", name: "claude-backup-light", room_id: room.id });
  await insert("media_players", { family_id: familyId, driver: "home_assistant", nickname: "claude-backup-speaker", config: { entity_id: "media_player.claude_backup" } });
  await insert("timers", { family_id: familyId, duration_seconds: 600, label: "claude-backup-eggs" });
  await insert("context_rules", { family_id: familyId, rule_id: "claude-backup-rule", enabled: false, config: { person_id: anna } });
  await insert("messages", { family_id: familyId, body: "claude-backup hello", sender_label: "claude-backup" });
  await insert("birthday_contact_tombstones", { family_id: familyId, contact_source: "people/claude-backup" });
  const [layout] = await insert("layouts", {
    family_id: familyId, name: "claude-backup-layout", width: 1080, height: 1920, grid: 48,
    home: [{ id: `schedule:${anna}`, widget: "schedule", x: 0, y: 0, w: 16, h: 16, text: "m", options: { personId: anna } }],
    screensaver: [],
  });
  await insert("settings", { family_id: familyId, key: "layout_defaults", value: { portrait: layout.id, landscape: null } });

  // Two uploaded photos, one small and one of several MB, as the upload
  // route stores them: a file and its thumbnail under the family's prefix.
  if (ROOT) {
    for (const [name, size] of [["small", 40_000], ["large", 6_000_000]] as const) {
      const key = `${familyId}/${STAMP}-${name}.jpg`;
      const thumb = `${familyId}/${STAMP}-${name}-thumb.webp`;
      await putObject("family-photos", key, randomBytes(size));
      await putObject("family-photos", thumb, randomBytes(2_000));
      photoKeys.push(key, thumb);
      await insert("family_photos", {
        family_id: familyId, storage_path: key, thumbnail_path: thumb, mime_type: "image/jpeg", byte_size: size,
        width: 4000, height: 3000, content_sha256: createHash("sha256").update(name + STAMP).digest("hex"),
      });
    }
  }

  source = { id: familyId, cookie, seriesId: series.id, occurrences: occurrences.length - 1, skippedDay: second.series_day };

  const exported = await exportBackup(req(`/api/export?family_id=${familyId}`, { cookie }));
  expect(exported.status).toBe(200);
  backup = await exported.json();
});

test.afterAll(async () => {
  if (!db) return;
  try {
    // Deleting a family leaves its files: every key written or linked here.
    for (const id of made) {
      const { data } = await db.from("family_photos").select("storage_path, thumbnail_path").eq("family_id", id);
      for (const p of data ?? []) photoKeys.push(p.storage_path, ...(p.thumbnail_path ? [p.thumbnail_path] : []));
    }
    if (ROOT) {
      await removeObjects("family-photos", [...new Set(photoKeys)]);
      for (const id of made) await rmdir(join(ROOT, "family-photos", id)).catch(() => {});
    }
    for (const id of made) await db.rpc("delete_family", { p_family_id: id });
  } finally {
    await db.from("devices").delete().eq("hardware_id", NAME);
    await db.from("devices").delete().eq("hardware_id", RESTORED_DEVICE);
    await db.from("devices").delete().eq("hardware_id", OTHER_DEVICE);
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

test("every table comes back with its rows, and every photo with its bytes", async () => {
  test.skip(!ROOT, "needs FILES_DIR for the photo files");
  for (const table of NEW_TABLES) expect(backup.data[table]?.length, table).toBeGreaterThan(0);
  expect(backup.data.family_photos).toHaveLength(2);

  const { status, json } = await restore(backup, source.cookie);
  expect(status, JSON.stringify(json)).toBe(200);
  expect(json.warnings).toEqual([]);

  // The restored family, exported the same way, holds as many rows of every table.
  const [device] = await insert("devices", { family_id: json.family_id, name: RESTORED_DEVICE, hardware_id: RESTORED_DEVICE });
  const cookie = await createSession({ familyId: json.family_id, deviceId: device.id });
  const res = await exportBackup(req(`/api/export?family_id=${json.family_id}`, { cookie }));
  expect(res.status).toBe(200);
  const again = await res.json();
  const counts = (data: Record<string, unknown[]>) => Object.fromEntries(Object.keys(backup.data).map((t) => [t, data[t]?.length ?? 0]));
  expect(counts(again.data)).toEqual(counts(backup.data));
  console.log("restored rows per table:", JSON.stringify(counts(again.data)));

  // References inside the new tables point at the restored rows.
  const people = await rows("people", "family_id", json.family_id, "id, name");
  const anna = people.find((p) => p.name === "claude-backup-anna")!.id;
  const [room] = await rows("rooms", "family_id", json.family_id, "id");
  const [item] = await rows("catalogue_items", "family_id", json.family_id, "room_id");
  expect(item.room_id).toBe(room.id);
  const [layout] = await rows("layouts", "family_id", json.family_id, "id, home");
  expect(layout.home[0].options.personId).toBe(anna);
  expect(layout.home[0].id).toBe(`schedule:${anna}`);
  const defaults = (await rows("settings", "family_id", json.family_id, "key, value")).find((r) => r.key === "layout_defaults");
  expect(defaults.value).toEqual({ portrait: layout.id, landscape: null });
  const [rule] = await rows("context_rules", "family_id", json.family_id, "config");
  expect(rule.config).toEqual({ person_id: anna });
  const done = (await rows("todo_occurrences", "family_id", json.family_id, "status, completed_by")).find((o) => o.status === "done");
  expect(done.completed_by).toBe(anna);
  // The log is the backup's own, not one "created" per task dated today.
  const kinds = (data: any[]) => data.map((e) => `${e.kind}:${e.day}`).sort();
  expect(kinds(await rows("todo_events", "family_id", json.family_id, "kind, day"))).toEqual(kinds(backup.data.todo_events));

  // The photo files: same bytes, under the restored family's own keys.
  const photos = await rows("family_photos", "family_id", json.family_id, "storage_path, thumbnail_path, content_sha256, byte_size");
  expect(photos).toHaveLength(2);
  for (const photo of photos) {
    const original = backup.data.family_photos.find((p: any) => p.content_sha256 === photo.content_sha256);
    expect(photo.storage_path.startsWith(`${json.family_id}/`)).toBe(true);
    expect(photo.thumbnail_path.startsWith(`${json.family_id}/`)).toBe(true);
    expect(await sha256(photo.storage_path)).toBe(await sha256(original.storage_path));
    expect(await sha256(photo.thumbnail_path)).toBe(await sha256(original.thumbnail_path));
    console.log("photo", photo.byte_size, "bytes,", (await sha256(photo.storage_path)).slice(0, 12), "= original");
  }
});

test("a restore not signed in to a family that still exists here leaves its photos out, and says so", async () => {
  test.skip(!ROOT, "needs FILES_DIR for the photo files");
  const { status, json } = await restore(backup);
  expect(status, JSON.stringify(json)).toBe(200);
  expect(json.warnings).toEqual([expect.stringContaining("photos: skipped 2 photo(s)")]);
  expect(await rows("family_photos", "family_id", json.family_id)).toHaveLength(0);
  expect(await rows("rooms", "family_id", json.family_id)).toHaveLength(1);
});

test("a backup naming a family that is not on this server takes no files from the folder", async () => {
  test.skip(!ROOT, "needs FILES_DIR for the photo files");
  // What a deleted family left behind, and a hand-made backup naming it.
  const gone = crypto.randomUUID();
  const crafted = structuredClone(backup);
  crafted.family.id = gone;
  const leftovers: string[] = [];
  for (const p of crafted.data.family_photos) {
    for (const col of ["storage_path", "thumbnail_path"]) {
      const key = String(p[col]).replace(source.id, gone);
      await putObject("family-photos", key, Buffer.from("left behind"));
      leftovers.push(key);
      p[col] = key;
    }
    p.family_id = gone;
  }
  try {
    const { status, json } = await restore(crafted, source.cookie);
    expect(status, JSON.stringify(json)).toBe(200);
    expect(json.warnings).toEqual([expect.stringContaining("their family is not on this server")]);
    expect(await rows("family_photos", "family_id", json.family_id)).toHaveLength(0);
  } finally {
    await removeObjects("family-photos", leftovers);
    await rmdir(join(ROOT!, "family-photos", gone)).catch(() => {});
  }
});

test("a backup made before these tables were exported restores without them", async () => {
  const old = structuredClone(backup);
  for (const table of NEW_TABLES) delete old.data[table];
  old.data.settings = old.data.settings.filter((r: any) => r.key !== "layout_defaults");
  const { status, json } = await restore(old, source.cookie);
  expect(status, JSON.stringify(json)).toBe(200);
  expect(json.warnings).toEqual([]);
  expect(await rows("rooms", "family_id", json.family_id)).toHaveLength(0);
  expect(await rows("todos", "family_id", json.family_id)).toHaveLength(1);
  // As before: the restored task's "created" entry stays when the backup has no log.
  expect((await rows("todo_events", "family_id", json.family_id, "kind")).map((e) => e.kind)).toEqual(["created"]);
});

// ---------------------------------------------------------------- the archive

async function archiveBytes(cookie: string): Promise<Buffer> {
  const res = await exportArchive(req(`/api/export/archive?family_id=${source.id}`, { cookie }));
  expect(res.status).toBe(200);
  const bytes = Buffer.from(await res.arrayBuffer());
  expect(bytes.length).toBe(Number(res.headers.get("content-length")));
  return bytes;
}

async function restoreArchive(bytes: Buffer, cookie?: string) {
  aMinuteLater();
  const res = await importArchive(
    new NextRequest("http://localhost:3000/api/import/archive", {
      method: "POST",
      body: new ReadableStream({
        start(c) {
          for (let i = 0; i < bytes.length; i += 65536) c.enqueue(new Uint8Array(bytes.subarray(i, i + 65536)));
          c.close();
        },
      }),
      // Node's fetch needs it for a streamed body.
      ...({ duplex: "half" } as Record<string, unknown>),
      headers: { "content-type": "application/zip", ...lanPeer("10.95"), ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}) },
    }),
  );
  const json = await res.json();
  if (json.family_id) made.push(json.family_id);
  return { status: res.status, json };
}

async function familiesNamed(name: string) {
  return (await rows("families", "name", name, "id")).length;
}

test("the archive carries every file, and a restore from it brings each back byte for byte", async () => {
  test.skip(!ROOT, "needs FILES_DIR for the photo files");
  const bytes = await archiveBytes(source.cookie);
  const { status, json } = await restoreArchive(bytes, source.cookie);
  expect(status, JSON.stringify(json)).toBe(200);
  expect(json.warnings).toEqual([]);
  expect(json.files_restored).toBe(4); // two photos, two thumbnails
  const photos = await rows("family_photos", "family_id", json.family_id, "storage_path, thumbnail_path, content_sha256");
  expect(photos).toHaveLength(2);
  for (const photo of photos) {
    const original = backup.data.family_photos.find((p: any) => p.content_sha256 === photo.content_sha256);
    expect(await sha256(photo.storage_path)).toBe(await sha256(original.storage_path));
    expect(await sha256(photo.thumbnail_path)).toBe(await sha256(original.thumbnail_path));
  }
});

test("restored from the archive, the photos need no access to the old family's files", async () => {
  test.skip(!ROOT, "needs FILES_DIR for the photo files");
  // Signed in to another family of this server (the old one still exists):
  // the plain JSON backup would leave the photos out; the archive has them.
  const [device] = await insert("devices", { family_id: made.at(-1), name: OTHER_DEVICE, hardware_id: OTHER_DEVICE });
  const other = await createSession({ familyId: made.at(-1)!, deviceId: device.id });
  const { status, json } = await restoreArchive(await archiveBytes(source.cookie), other);
  expect(status, JSON.stringify(json)).toBe(200);
  expect(json.warnings).toEqual([]);
  expect(await rows("family_photos", "family_id", json.family_id)).toHaveLength(2);
});

test("on a server with a family, an archive needs a signed-in device", async () => {
  const { status, json } = await restoreArchive(await archiveBytes(source.cookie));
  expect(status).toBe(401);
  expect(json.error).toBe("sign_in_required");
});

test("a cut-off, changed, padded or escaping archive is refused, and leaves nothing behind", async () => {
  test.skip(!ROOT, "needs FILES_DIR for the photo files");
  const bytes = await archiveBytes(source.cookie);
  const before = await familiesNamed(NAME);
  const filesBefore = (await rows("family_photos", "storage_path", backup.data.family_photos[0].storage_path)).length;

  // Cut off half way, as a broken download.
  const cut = await restoreArchive(bytes.subarray(0, Math.floor(bytes.length / 2)), source.cookie);
  expect(cut.status).toBe(400);
  expect(cut.json.error).toMatch(/incomplete|ends in the middle/);

  // One byte of a photo changed: the entry's checksum no longer holds.
  const changed = Buffer.from(bytes);
  changed[200] ^= 0xff;
  const tampered = await restoreArchive(changed, source.cookie);
  expect(tampered.status).toBe(400);
  expect(tampered.json.error).toMatch(/damaged/);

  // A file the document does not list, with a checksum of its own that holds.
  const parts: Uint8Array[] = [];
  const extra = Buffer.from("not in the list");
  const docStart = bytes.indexOf(Buffer.from('{"format"'));
  const docEnd = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), docStart);
  const doc = bytes.subarray(docStart, docEnd);
  for await (const c of zipChunks([
    { name: `files/family-photos/${source.id}/sneaked.jpg`, size: extra.length, crc: async () => crc32(extra), body: async function* () { yield extra; } },
    { name: "tiedenwerk-backup.json", size: doc.length, crc: async () => crc32(doc), body: async function* () { yield doc; } },
  ])) parts.push(c);
  const padded = await restoreArchive(Buffer.concat(parts), source.cookie);
  expect(padded.status).toBe(400);
  expect(padded.json.error).toMatch(/not listed/);

  // A path out of its folder.
  const escape: Uint8Array[] = [];
  for await (const c of zipChunks([
    { name: "files/family-photos/../../../etc/escaped", size: extra.length, crc: async () => crc32(extra), body: async function* () { yield extra; } },
    { name: "tiedenwerk-backup.json", size: doc.length, crc: async () => crc32(doc), body: async function* () { yield doc; } },
  ])) escape.push(c);
  const escaped = await restoreArchive(Buffer.concat(escape), source.cookie);
  expect(escaped.status).toBe(400);
  expect(escaped.json.error).toMatch(/no place in a backup/);

  // Nothing was made: no family, no file, no staging folder left.
  expect(await familiesNamed(NAME)).toBe(before);
  expect((await rows("family_photos", "storage_path", backup.data.family_photos[0].storage_path)).length).toBe(filesBefore);
  const { readdir } = await import("node:fs/promises");
  expect(await readdir(join(ROOT!, ".restore")).catch(() => [])).toEqual([]);
});

// ------------------------------------------------- only the family's own files

async function entries(bytes: Buffer): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(bytes)); c.close(); } });
  for await (const e of readZip(stream, { maxEntryBytes: 2 ** 30, maxEntries: 1e6, maxTotalBytes: 2 ** 40 })) {
    const parts: Buffer[] = [];
    for await (const c of e.body) parts.push(c);
    out.set(e.name, Buffer.concat(parts));
  }
  return out;
}

async function zipOf(files: Map<string, Buffer>): Promise<Buffer> {
  const sources: ZipSource[] = [...files].map(([name, b]) => ({ name, size: b.length, crc: async () => crc32(b), body: async function* () { yield b; } }));
  const parts: Uint8Array[] = [];
  for await (const c of zipChunks(sources)) parts.push(c);
  return Buffer.concat(parts);
}

test("the archive packs only the family's own files, whatever a picture's address names", async () => {
  test.skip(!ROOT, "needs FILES_DIR for the photo files");
  // Another family's files, and the family's own person pointing at them.
  const other = crypto.randomUUID();
  const theirs = [`${other}/secret.jpg`, `${other}/private.jpg`];
  await putObject("recipe-images", theirs[0], Buffer.from("not yours"));
  await putObject("family-photos", theirs[1], Buffer.from("not yours either"));
  const [person] = await rows("people", "family_id", source.id, "id, avatar_url");
  try {
    for (const [bucket, key] of [["recipe-images", theirs[0]], ["family-photos", theirs[1]]]) {
      await db.from("people").update({ avatar_url: `/storage/v1/object/public/${bucket}/${key}` }).eq("id", person.id);
      const files = await entries(await archiveBytes(source.cookie));
      const doc = JSON.parse(files.get("tiedenwerk-backup.json")!.toString());
      expect([...files.keys()].filter((n) => n.includes(other)), bucket).toEqual([]);
      expect(doc.storage.foreign_count, bucket).toBe(1);
      expect(doc.storage.objects.some((o: any) => o.path === key), bucket).toBe(false);
    }
  } finally {
    await db.from("people").update({ avatar_url: person.avatar_url }).eq("id", person.id);
    await removeObjects("recipe-images", [theirs[0]]);
    await removeObjects("family-photos", [theirs[1]]);
    for (const b of ["recipe-images", "family-photos"]) await rmdir(join(ROOT!, b, other)).catch(() => {});
  }
});

test("a file under another family's key in a hand-made archive is not placed", async () => {
  test.skip(!ROOT, "needs FILES_DIR for the photo files");
  const files = await entries(await archiveBytes(source.cookie));
  const doc = JSON.parse(files.get("tiedenwerk-backup.json")!.toString());
  const other = crypto.randomUUID();
  const key = `${other}/planted.jpg`;
  const bytes = Buffer.from("planted");
  const [person] = doc.data.people;
  person.avatar_url = `/storage/v1/object/public/recipe-images/${key}`;
  doc.storage.objects.push({ table: "people", row_id: person.id, bucket: "recipe-images", path: key, column: "avatar_url" });
  doc.storage.files.push({ bucket: "recipe-images", path: key, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  files.delete("tiedenwerk-backup.json");
  files.set(`files/recipe-images/${key}`, bytes);
  files.set("tiedenwerk-backup.json", Buffer.from(JSON.stringify(doc)));
  try {
    const { status, json } = await restoreArchive(await zipOf(files), source.cookie);
    expect(status, JSON.stringify(json)).toBe(200);
    expect(json.warnings).toEqual([expect.stringContaining("left out 1 picture(s)")]);
    expect(objectFile("recipe-images", key, ROOT!) && (await readFile(objectFile("recipe-images", key, ROOT!)!).catch(() => null))).toBeNull();
  } finally {
    await removeObjects("recipe-images", [key]);
    await rmdir(join(ROOT!, "recipe-images", other)).catch(() => {});
  }
});

test("an all-day event's dates travel through the backup and its restore (#733)", async () => {
  const [calendar] = await rows("calendars", "family_id", source.id, "id");
  const [event] = await insert("events", {
    calendar_id: calendar.id, title: "claude-backup-holiday", all_day: true,
    starts_on: "2026-12-24", ends_on: "2026-12-26",
    start_at: "2026-12-24T12:00:00Z", end_at: "2026-12-26T12:00:00Z",
  });
  const restoredDays = async (familyId: string) => {
    const [restoredCalendar] = await rows("calendars", "family_id", familyId, "id");
    const found = await rows("events", "calendar_id", restoredCalendar.id, "title, starts_on, ends_on");
    return found.find((e) => e.title === "claude-backup-holiday");
  };
  try {
    const exported = await exportBackup(req(`/api/export?family_id=${source.id}`, { cookie: source.cookie }));
    const document = await exported.json();
    expect(document.data.events.find((e: any) => e.id === event.id)).toMatchObject({ starts_on: "2026-12-24", ends_on: "2026-12-26" });

    const fromJson = await restore(document);
    expect(fromJson.status, JSON.stringify(fromJson.json)).toBe(200);
    expect(await restoredDays(fromJson.json.family_id)).toMatchObject({ starts_on: "2026-12-24", ends_on: "2026-12-26" });

    // A backup made before the dates existed: the database reads them from
    // the instants it carries (migrations/120), here the family's midnights.
    const old = structuredClone(document);
    for (const e of old.data.events) { delete e.starts_on; delete e.ends_on; }
    const fromOld = await restore(old);
    expect(fromOld.status, JSON.stringify(fromOld.json)).toBe(200);
    expect(await restoredDays(fromOld.json.family_id)).toMatchObject({ starts_on: "2026-12-24", ends_on: "2026-12-26" });
  } finally {
    await db.from("events").delete().eq("id", event.id);
  }
});

test("an all-day event's dates travel through the archive and its restore (#733)", async () => {
  // The archive route keeps its files under FILES_DIR, in this process.
  test.skip(!ROOT, "needs FILES_DIR for the archive");
  const [calendar] = await rows("calendars", "family_id", source.id, "id");
  const [event] = await insert("events", {
    calendar_id: calendar.id, title: "claude-backup-holiday", all_day: true,
    starts_on: "2026-12-24", ends_on: "2026-12-26",
    start_at: "2026-12-24T12:00:00Z", end_at: "2026-12-26T12:00:00Z",
  });
  const restoredDays = async (familyId: string) => {
    const [restoredCalendar] = await rows("calendars", "family_id", familyId, "id");
    const found = await rows("events", "calendar_id", restoredCalendar.id, "title, starts_on, ends_on");
    return found.find((e) => e.title === "claude-backup-holiday");
  };
  try {
    const fromArchive = await restoreArchive(await archiveBytes(source.cookie), source.cookie);
    expect(fromArchive.status, JSON.stringify(fromArchive.json)).toBe(200);
    expect(await restoredDays(fromArchive.json.family_id)).toMatchObject({ starts_on: "2026-12-24", ends_on: "2026-12-26" });
  } finally {
    await db.from("events").delete().eq("id", event.id);
  }
});
