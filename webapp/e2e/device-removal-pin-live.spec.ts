import { test, expect } from "@playwright/test";
import { hasServiceKey } from "./helpers/service-key";
import { allowNewFamilies, lanPeer } from "./helpers/test-peer";
import { NextRequest } from "next/server";
import { createAdminClient } from "../src/lib/db/server";
import { SESSION_COOKIE } from "../src/lib/session";
import { requireSession } from "../src/lib/require-session";
import { POST as createFamily } from "../src/app/api/session/create/route";
import { POST as joinFamily } from "../src/app/api/session/join/route";
import { POST as pinRoute } from "../src/app/api/pin/route";
import { DELETE as removeDevice } from "../src/app/api/devices/[id]/route";
import { PUT as setKiosk } from "../src/app/api/devices/[id]/kiosk/route";

/**
 * Removing a screen and switching it to a wall screen, against a real
 * database, in process with real session cookies: DELETE /api/devices/[id]
 * and PUT /api/devices/[id]/kiosk ask for the settings PIN like every other
 * setting under Settings -> Devices; with no PIN set they behave as those do
 * (unlocked); a device that is not a wall screen may remove itself
 * ("Leave family") without it, a wall screen only with it; a
 * removed device's session ends with it; another family's device is a 404
 * once unlocked, and the same 403 as any id before.
 *
 * The browser cannot go round the routes: device-removal-db.spec.ts shows
 * the privileges are gone (migrations/116_device_removal_server_only.sql).
 *
 * Needs KINBOARD_SERVICE_ROLE_KEY and POSTGREST_URL (or SUPABASE_URL);
 * skipped without. Families and devices are `claude-device-pin-*`, deleted
 * afterwards (sessions cascade).
 */

const HAS_STACK = hasServiceKey() && !!(process.env.POSTGREST_URL || process.env.SUPABASE_URL);
test.skip(!HAS_STACK, "needs KINBOARD_SERVICE_ROLE_KEY and POSTGREST_URL for a running stack");
allowNewFamilies();
test.describe.configure({ mode: "serial" });

const STAMP = Date.now();
const P = `claude-device-pin-${STAMP}`;
const PIN = "4711";

interface Screen {
  device: string;
  cookie: string;
}
let db: any;
let familyId = "";
let joinCode = "";
let parent: Screen; // made the family
let kitchen: Screen;
let phone: Screen;
let spare: Screen;
let wallNoPin: Screen; // a wall screen leaving before any PIN is set
let wall: Screen; // a wall screen leaving once the PIN is set
let stranger: Screen & { family: string };
const made: string[] = [];

function req(path: string, init: { method?: string; body?: unknown; cookie?: string } = {}): NextRequest {
  return new NextRequest(`http://localhost:3000${path}`, {
    method: init.method ?? "GET",
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    headers: {
      "content-type": "application/json",
      ...lanPeer("10.97"),
      ...(init.cookie ? { cookie: `${SESSION_COOKIE}=${init.cookie}` } : {}),
    },
  });
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const remove = (who: Screen, id: string) => removeDevice(req(`/api/devices/${id}`, { method: "DELETE", cookie: who.cookie }), ctx(id));
const kiosk = (who: Screen, id: string, body: unknown) =>
  setKiosk(req(`/api/devices/${id}/kiosk`, { method: "PUT", cookie: who.cookie, body }), ctx(id));

async function join(name: string): Promise<Screen> {
  const res = await joinFamily(req("/api/session/join", { method: "POST", body: { joinCode, deviceName: name, hardwareId: name } }));
  const json = await res.json();
  expect(res.status, JSON.stringify(json)).toBe(200);
  return { device: json.device.id, cookie: res.cookies.get(SESSION_COOKIE)!.value };
}

async function createFamilyScreen(name: string): Promise<Screen & { family: string }> {
  const res = await createFamily(req("/api/session/create", { method: "POST", body: { familyName: name, deviceName: name, hardwareId: name } }));
  const json = await res.json();
  if (json.family?.id) made.push(json.family.id);
  expect(res.status, JSON.stringify(json)).toBe(200);
  return { family: json.family.id, device: json.device.id, cookie: res.cookies.get(SESSION_COOKIE)!.value };
}

async function exists(id: string): Promise<boolean> {
  const { data } = await db.from("devices").select("id").eq("id", id).maybeSingle();
  return !!data;
}
async function isKiosk(id: string): Promise<boolean> {
  return (await db.from("devices").select("is_kiosk").eq("id", id).single()).data.is_kiosk;
}
async function lockAll() {
  await db.from("device_sessions").update({ settings_unlocked_until: null }).eq("family_id", familyId);
}
async function pin(who: Screen, action: "set" | "verify", value: string) {
  return pinRoute(req("/api/pin", { method: "POST", cookie: who.cookie, body: { family_id: familyId, action, pin: value } }));
}
async function signedIn(who: Screen): Promise<boolean> {
  return (await requireSession(req("/api/anything", { cookie: who.cookie }))).ok;
}

test.beforeAll(async () => {
  test.setTimeout(60_000);
  db = createAdminClient();
  const first = await createFamilyScreen(`${P}-parent`);
  familyId = first.family;
  parent = first;
  joinCode = (await db.from("families").select("join_code").eq("id", familyId).single()).data.join_code;
  kitchen = await join(`${P}-kitchen`);
  phone = await join(`${P}-phone`);
  spare = await join(`${P}-spare`);
  wallNoPin = await join(`${P}-wall-nopin`);
  wall = await join(`${P}-wall`);
  await db.from("devices").update({ is_kiosk: true }).in("id", [wallNoPin.device, wall.device]);
  stranger = await createFamilyScreen(`${P}-stranger`);
});

test.afterAll(async () => {
  if (!db) return;
  try {
    if (made.length) await db.from("families").delete().in("id", made);
  } finally {
    await db.from("devices").delete().like("hardware_id", `${P}-%`);
  }
  const { count } = await db.from("devices").select("id", { count: "exact", head: true }).like("hardware_id", `${P}-%`);
  expect(count).toBe(0);
});

test("without a session: 401, nothing removed or switched", async () => {
  const id = kitchen.device;
  const del = await removeDevice(req(`/api/devices/${id}`, { method: "DELETE" }), ctx(id));
  expect(del.status).toBe(401);
  const put = await setKiosk(req(`/api/devices/${id}/kiosk`, { method: "PUT", body: { is_kiosk: true } }), ctx(id));
  expect(put.status).toBe(401);
  expect(await exists(id)).toBe(true);
  expect(await isKiosk(id)).toBe(false);
});

test("no settings PIN set: like the other device settings, nothing is asked", async () => {
  const on = await kiosk(phone, kitchen.device, { is_kiosk: true });
  expect(on.status, await on.clone().text()).toBe(200);
  expect((await on.json()).device.is_kiosk).toBe(true);
  expect(await isKiosk(kitchen.device)).toBe(true);

  const del = await remove(phone, spare.device);
  expect(del.status, await del.clone().text()).toBe(200);
  expect(await exists(spare.device)).toBe(false);
  // Its session went with it: that screen is signed out.
  expect(await signedIn(spare)).toBe(false);
});

test("no settings PIN set: a wall screen leaves the family without being asked", async () => {
  const del = await remove(wallNoPin, wallNoPin.device);
  expect(del.status, await del.clone().text()).toBe(200);
  expect(await exists(wallNoPin.device)).toBe(false);
  expect(await signedIn(wallNoPin)).toBe(false);
});

test("with a PIN, not entered: 403 pin_required, and the kitchen display stays", async () => {
  const set = await pin(parent, "set", PIN);
  expect(set.status, await set.clone().text()).toBe(200);
  await lockAll();

  const del = await remove(phone, kitchen.device);
  expect(del.status).toBe(403);
  expect((await del.json()).error).toBe("pin_required");
  expect(await exists(kitchen.device)).toBe(true);
  expect(await signedIn(kitchen)).toBe(true);

  const off = await kiosk(phone, kitchen.device, { is_kiosk: false });
  expect(off.status).toBe(403);
  expect((await off.json()).error).toBe("pin_required");
  // Not on itself either: a phone calling itself a wall screen stops opening on its owner's page.
  const self = await kiosk(phone, phone.device, { is_kiosk: true });
  expect(self.status).toBe(403);
  expect(await isKiosk(kitchen.device)).toBe(true);
  expect(await isKiosk(phone.device)).toBe(false);
});

test("a wrong PIN unlocks nothing", async () => {
  await lockAll();
  const wrong = await pin(phone, "verify", "0000");
  expect((await wrong.json()).valid).toBe(false);
  expect((await remove(phone, kitchen.device)).status).toBe(403);
  expect((await kiosk(phone, kitchen.device, { is_kiosk: false })).status).toBe(403);
  expect(await exists(kitchen.device)).toBe(true);
});

test("another family's device, or no device: the same 403 before the PIN, 404 after, never removed", async () => {
  await lockAll();
  const ghost = "c1a0de00-0116-4000-8000-0000000000ff";
  const foreignLocked = await remove(phone, stranger.device);
  const ghostLocked = await remove(phone, ghost);
  expect(foreignLocked.status).toBe(403);
  expect(ghostLocked.status).toBe(403);
  expect(await foreignLocked.json()).toEqual(await ghostLocked.json());

  const right = await pin(phone, "verify", PIN);
  expect((await right.json()).valid).toBe(true);
  for (const id of [stranger.device, ghost, "not-a-uuid"]) {
    const del = await remove(phone, id);
    expect(del.status, id).toBe(404);
    expect(await del.json(), id).toEqual({ error: "not found" });
    const put = await kiosk(phone, id, { is_kiosk: true });
    expect(put.status, id).toBe(404);
  }
  expect(await exists(stranger.device)).toBe(true);
  expect(await isKiosk(stranger.device)).toBe(false);
  expect(await signedIn(stranger)).toBe(true);
});

test("with the right PIN: the kiosk switch writes, a bad body is refused, and the device is removed with its session", async () => {
  // Still unlocked from the test before.
  const bad = await kiosk(phone, kitchen.device, { is_kiosk: "yes" });
  expect(bad.status).toBe(400);
  const extra = await kiosk(phone, kitchen.device, { is_kiosk: false, person_id: null });
  expect(extra.status).toBe(400);

  const off = await kiosk(phone, kitchen.device, { is_kiosk: false });
  expect(off.status, await off.clone().text()).toBe(200);
  const row = (await off.json()).device as Record<string, unknown>;
  expect(row.is_kiosk).toBe(false);
  expect(row).not.toHaveProperty("hardware_id");
  expect(await isKiosk(kitchen.device)).toBe(false);

  const del = await remove(phone, kitchen.device);
  expect(del.status, await del.clone().text()).toBe(200);
  expect(await exists(kitchen.device)).toBe(false);
  const { count } = await db.from("device_sessions").select("id", { count: "exact", head: true }).eq("device_id", kitchen.device);
  expect(count).toBe(0);
  expect(await signedIn(kitchen)).toBe(false);
});

test("Leave family on a wall screen: PIN required, a wrong one refused, the right one removes it", async () => {
  await lockAll();
  const locked = await remove(wall, wall.device);
  expect(locked.status).toBe(403);
  expect((await locked.json()).error).toBe("pin_required");
  expect(await exists(wall.device)).toBe(true);
  expect(await signedIn(wall)).toBe(true);

  const wrong = await pin(wall, "verify", "0000");
  expect((await wrong.json()).valid).toBe(false);
  expect((await remove(wall, wall.device)).status).toBe(403);
  expect(await exists(wall.device)).toBe(true);

  const right = await pin(wall, "verify", PIN);
  expect((await right.json()).valid).toBe(true);
  const del = await remove(wall, wall.device);
  expect(del.status, await del.clone().text()).toBe(200);
  expect(await exists(wall.device)).toBe(false);
  expect(await signedIn(wall)).toBe(false);
});

test("Leave family: a device that is not a wall screen removes itself without the PIN", async () => {
  await lockAll();
  const del = await remove(phone, phone.device);
  expect(del.status, await del.clone().text()).toBe(200);
  expect(await exists(phone.device)).toBe(false);
  expect(await signedIn(phone)).toBe(false);
  // The parent's screen is untouched.
  expect(await signedIn(parent)).toBe(true);
});
