import { test, expect, request as pwRequest, type APIRequestContext } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { postJoin } from "./session";
import { psql, psqlRow } from "./helpers/assistant-connect";

/**
 * The notification area against a running stack (RFC-026, migration 104):
 * a notification the pipeline sends is recorded once per device it went
 * to, and each device reads its own record through /rest/v1 with its own
 * token -- the path the browser takes -- and none of another device's, in
 * its family or another. A device marks its own read and can't reach
 * another's, nor write a row. The sender is the debug trigger's test push,
 * which goes through sendPushToMultiple like every sender; the devices get
 * notifications through the desktop app's switch, which needs no browser.
 * In families of their own, removed afterwards. FAMILY_CODE says there is a
 * stack (e2e.yml sets it).
 */

test.skip(!process.env.FAMILY_CODE, "needs FAMILY_CODE and a running stack");
test.describe.configure({ mode: "serial" });

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3000";
const P = "claude-notify-area-";

type Device = { api: APIRequestContext; id: string };
let phone: Device;
let wall: Device;
let theirs: Device;
let famId = "";
let otherFam = "";

function purge(ids: string[]) {
  for (const id of ids.filter(Boolean)) {
    psql(`DELETE FROM devices WHERE family_id = '${id}'`);
    psql(`DELETE FROM families WHERE id = '${id}'`);
  }
}

async function join(family: string, name: string): Promise<Device> {
  const code = psqlRow(`SELECT join_code FROM families WHERE id = '${family}'`);
  const api = await pwRequest.newContext({ baseURL: BASE });
  const res = await postJoin(api, { joinCode: code, hardwareId: `${P}${randomBytes(4).toString("hex")}`, deviceName: `${P}${name}` });
  expect(res.ok(), await res.text()).toBe(true);
  const id = ((await res.json()) as { device: { id: string } }).device.id;
  // Notifications on, as the desktop app switches them on: a row in push_subscriptions.
  const on = await api.put("/api/desktop/notifications");
  expect(on.ok(), await on.text()).toBe(true);
  return { api, id };
}

/** The device's token for /rest/v1, as the browser gets it. */
async function token(d: Device): Promise<string> {
  const body = (await (await d.api.get("/api/session/token")).json()) as { token: string | null };
  expect(body.token).toBeTruthy();
  return body.token!;
}

async function rest(d: Device, path: string, init: { method?: string; body?: unknown; prefer?: string } = {}) {
  const res = await fetch(`${BASE}/rest/v1/${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${await token(d)}`,
      Accept: "application/json",
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(init.prefer ? { Prefer: init.prefer } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // kept as text
  }
  return { status: res.status, body, range: res.headers.get("content-range") ?? "" };
}

const own = async (d: Device) => {
  const res = await rest(d, "device_notifications?select=id,device_id,title,url,read_at&order=created_at.desc");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { id: string; device_id: string; title: string; url: string; read_at: string | null }[];
};

test.beforeAll(async () => {
  test.setTimeout(120_000);
  purge(psql(`SELECT string_agg(id::text, ',') FROM families WHERE name LIKE '${P}%'`).split(","));
  famId = psqlRow(`INSERT INTO families (name, join_code, setup_completed) VALUES ('${P}family', 'CA${randomBytes(4).toString("hex").toUpperCase()}', true) RETURNING id`);
  otherFam = psqlRow(`INSERT INTO families (name, join_code, setup_completed) VALUES ('${P}other', 'CA${randomBytes(4).toString("hex").toUpperCase()}', true) RETURNING id`);
  phone = await join(famId, "phone");
  wall = await join(famId, "wall");
  psql(`UPDATE devices SET is_kiosk = true WHERE id = '${wall.id}'`);
  theirs = await join(otherFam, "theirs");
});

test.afterAll(async () => {
  purge([famId, otherFam]);
  await phone?.api.dispose();
  await wall?.api.dispose();
  await theirs?.api.dispose();
  expect(psql(`SELECT count(*) FROM families WHERE name LIKE '${P}%'`)).toBe("0");
});

test("a push to the family is recorded once for each device it went to", async () => {
  const sent = await phone.api.post("/api/notifications/debug-trigger", { data: { familyId: famId, action: "test-push" } });
  expect(sent.ok(), await sent.text()).toBe(true);
  expect(psql(`SELECT count(*) FROM device_notifications WHERE family_id = '${famId}'`)).toBe("2");
  expect(psql(`SELECT count(DISTINCT device_id) FROM device_notifications WHERE family_id = '${famId}'`)).toBe("2");
  expect(psql(`SELECT count(*) FROM device_notifications WHERE family_id = '${otherFam}'`)).toBe("0");
});

test("each device reads its own record through /rest/v1, and no other device's", async () => {
  const mine = await own(phone);
  expect(mine).toHaveLength(1);
  expect(mine[0]).toMatchObject({ device_id: phone.id, url: "/settings/notifications", read_at: null });
  const onWall = await own(wall);
  expect(onWall.map((r) => r.device_id)).toEqual([wall.id]);
  // Asking for the other device by name changes nothing.
  const asked = await rest(phone, `device_notifications?select=id&device_id=eq.${wall.id}`);
  expect(asked.body).toEqual([]);
});

test("a device of another family reads none of them", async () => {
  expect(await own(theirs)).toEqual([]);
  const asked = await rest(theirs, `device_notifications?select=id&family_id=eq.${famId}`);
  expect(asked.body).toEqual([]);
});

test("a device marks its own read and can't reach another's", async () => {
  const [wallRow] = await own(wall);
  const reach = await rest(phone, `device_notifications?id=eq.${wallRow.id}`, {
    method: "PATCH", body: { read_at: new Date().toISOString() }, prefer: "return=minimal,count=exact",
  });
  expect(reach.range.split("/")[1]).toBe("0");
  expect((await own(wall))[0].read_at).toBeNull();

  const mark = await rest(phone, "device_notifications?read_at=is.null", {
    method: "PATCH", body: { read_at: new Date().toISOString() }, prefer: "return=minimal,count=exact",
  });
  expect(mark.status, JSON.stringify(mark.body)).toBeLessThan(300);
  expect(mark.range.split("/")[1]).toBe("1");
  expect((await own(phone))[0].read_at).not.toBeNull();
});

test("the browser can neither write a notification nor change its text", async () => {
  const forged = await rest(phone, "device_notifications", {
    method: "POST", body: { family_id: famId, device_id: phone.id, title: "forged" }, prefer: "return=minimal",
  });
  expect(forged.status).toBeGreaterThanOrEqual(400);
  const [row] = await own(phone);
  const retitle = await rest(phone, `device_notifications?id=eq.${row.id}`, {
    method: "PATCH", body: { title: "changed" }, prefer: "return=minimal",
  });
  expect(retitle.status).toBeGreaterThanOrEqual(400);
  expect(psql(`SELECT title FROM device_notifications WHERE id = '${row.id}'`)).not.toBe("changed");
  expect(psql(`SELECT count(*) FROM device_notifications WHERE title = 'forged'`)).toBe("0");
});

test("a removed device takes its record along", async () => {
  psql(`DELETE FROM devices WHERE id = '${wall.id}'`);
  expect(psql(`SELECT count(*) FROM device_notifications WHERE device_id = '${wall.id}'`)).toBe("0");
});
