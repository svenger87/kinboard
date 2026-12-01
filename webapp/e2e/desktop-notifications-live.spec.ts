import { test, expect, request as pwRequest, type APIRequestContext } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { postJoin } from "./session";
import { psql, psqlRow } from "./helpers/assistant-connect";

/**
 * Notifications in the desktop app against a running stack (RFC-025 §14):
 * a device switches them on, a push for it lands in its inbox once, the
 * inbox answers a waiting request as soon as one is queued, and a device of
 * another family, a revoked session or a device that switched them off gets
 * nothing. The "send test" button is the sender here: it goes through
 * lib/push-sender.ts like every other push. In families of their own,
 * removed afterwards. FAMILY_CODE says there is a stack (e2e.yml sets it).
 */

test.skip(!process.env.FAMILY_CODE, "needs FAMILY_CODE and a running stack");
test.describe.configure({ mode: "serial" });

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3000";
const P = "claude-desktop-notify-";
let pc: APIRequestContext;
let theirs: APIRequestContext;
let famId = "";
let otherFam = "";
let pcId = "";
let theirId = "";

function purge(ids: string[]) {
  for (const id of ids.filter(Boolean)) {
    psql(`DELETE FROM devices WHERE family_id = '${id}'`);
    psql(`DELETE FROM families WHERE id = '${id}'`);
  }
}

async function join(family: string): Promise<{ api: APIRequestContext; id: string }> {
  const code = psqlRow(`SELECT join_code FROM families WHERE id = '${family}'`);
  const api = await pwRequest.newContext({ baseURL: BASE });
  const res = await postJoin(api, { joinCode: code, hardwareId: `${P}${randomBytes(4).toString("hex")}`, deviceName: `${P}device` });
  expect(res.ok(), await res.text()).toBe(true);
  return { api, id: ((await res.json()) as { device: { id: string } }).device.id };
}

const inbox = async (api: APIRequestContext, wait = 0) => {
  const res = await api.get(`/api/desktop/notifications/inbox?wait=${wait}`);
  return { status: res.status(), body: res.ok() ? ((await res.json()) as { enabled: boolean; notifications: { title: string; url: string }[] }) : null };
};

const sendTest = (api: APIRequestContext, deviceId: string, familyId: string) =>
  api.post("/api/notifications/send-test", { data: { deviceId, familyId } });

test.beforeAll(async () => {
  test.setTimeout(120_000);
  purge(psql(`SELECT string_agg(id::text, ',') FROM families WHERE name LIKE '${P}%'`).split(","));
  famId = psqlRow(`INSERT INTO families (name, join_code, setup_completed) VALUES ('${P}family', 'CN${randomBytes(4).toString("hex").toUpperCase()}', true) RETURNING id`);
  otherFam = psqlRow(`INSERT INTO families (name, join_code, setup_completed) VALUES ('${P}other', 'CN${randomBytes(4).toString("hex").toUpperCase()}', true) RETURNING id`);
  ({ api: pc, id: pcId } = await join(famId));
  ({ api: theirs, id: theirId } = await join(otherFam));
});

test.afterAll(async () => {
  purge([famId, otherFam]);
  await pc?.dispose();
  await theirs?.dispose();
  expect(psql(`SELECT count(*) FROM families WHERE name LIKE '${P}%'`)).toBe("0");
});

test("off until the device switches them on: the inbox says so and hands nothing out", async () => {
  expect((await pc.get("/api/desktop/notifications").then((r) => r.json())).enabled).toBe(false);
  expect(await inbox(pc)).toEqual({ status: 200, body: { enabled: false, notifications: [] } });
});

test("switched on, a push for the device arrives once, with its page", async () => {
  const on = await pc.put("/api/desktop/notifications");
  expect(on.ok(), await on.text()).toBe(true);
  expect(psql(`SELECT endpoint || ':' || is_active FROM push_subscriptions WHERE device_id = '${pcId}'`)).toBe(`tiedenwerk-desktop:${pcId}:true`);

  const sent = await sendTest(pc, pcId, famId);
  expect(await sent.json()).toEqual({ success: true });
  const first = await inbox(pc);
  expect(first.body?.enabled).toBe(true);
  expect(first.body?.notifications.map((n) => n.url)).toEqual(["/settings/notifications"]);
  expect((await inbox(pc)).body?.notifications).toEqual([]);
});

test("a waiting request answers as soon as something is queued, not at its timeout", async () => {
  const started = Date.now();
  const waiting = inbox(pc, 20);
  await new Promise((r) => setTimeout(r, 1500));
  expect((await sendTest(pc, pcId, famId)).ok()).toBe(true);
  const got = await waiting;
  expect(got.body?.notifications).toHaveLength(1);
  expect(Date.now() - started).toBeLessThan(10_000);
});

test("another family's device can neither send to this one nor read its inbox", async () => {
  await theirs.put("/api/desktop/notifications");
  expect((await sendTest(theirs, pcId, famId)).status()).toBe(401);
  expect((await sendTest(pc, pcId, famId)).ok()).toBe(true);
  expect((await inbox(theirs)).body?.notifications).toEqual([]);
  expect((await inbox(pc)).body?.notifications).toHaveLength(1);
  expect(theirId).not.toBe(pcId);
});

test("switched off, what waited is dropped and nothing more comes", async () => {
  expect((await sendTest(pc, pcId, famId)).ok()).toBe(true);
  expect((await pc.delete("/api/desktop/notifications")).ok()).toBe(true);
  expect(psql(`SELECT count(*) FROM tiedenwerk.desktop_notifications WHERE device_id = '${pcId}' AND delivered_at IS NULL`)).toBe("0");
  expect(await inbox(pc)).toEqual({ status: 200, body: { enabled: false, notifications: [] } });
});

test("a revoked session gets 401, not the device's notifications", async () => {
  expect((await pc.put("/api/desktop/notifications")).ok()).toBe(true);
  expect((await sendTest(pc, pcId, famId)).ok()).toBe(true);
  psql(`UPDATE device_sessions SET revoked_at = now() WHERE device_id = '${pcId}'`);
  expect((await inbox(pc)).status).toBe(401);
  expect(psql(`SELECT count(*) FROM tiedenwerk.desktop_notifications WHERE device_id = '${pcId}' AND delivered_at IS NULL`)).toBe("1");
});
