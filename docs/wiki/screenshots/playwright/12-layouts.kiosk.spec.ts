import { test, expect, request as pwRequest, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { getDemoJoinCode, killAnimations, pinClockToSchoolDay, setTheme, snap, waitForReady, SCREENSHOT_THEME } from "./helpers";
// @ts-expect-error plain ESM module shared with the node scripts
import { captureDay, captureMoment } from "../scripts/capture-date.mjs";
/** The capture day as a SQL date: the events below are relative to it, as the pinned clock is. */
const DAY = `DATE '${captureDay()}'`;

/**
 * Layouts (wiki page Layouts.md): the editor, Settings → Layouts, a screen's
 * layout picker in Settings → Devices, a designed screensaver on a 1080×1920
 * wall screen, and the same layout copied for 1920×1080.
 *
 * Self-contained: it joins the family as two wall screens ("Küche", portrait,
 * and "Flur", landscape) and a laptop, makes the layouts "Küche hochkant" and
 * "Flur quer" through the API, assigns them and sets them as the defaults,
 * adds three events for the coming days, and removes all of it afterwards.
 * Weather and news are stubbed in the browser. The UI is German whatever the
 * family's language, unless UI_LANG names another: then the UI, the demo
 * names and events are in that language (English names for any but German),
 * and every image is written with a -<lang> suffix before the theme's
 * (layouts-editor-arrange-en.png, layouts-editor-arrange-en-light.png), so
 * the wiki's German images are never overwritten.
 *
 * Runs against either stack:
 *
 *   the toolchain's anonymised demo stack (README.md):
 *     npm run capture -- 12-layouts --project=kiosk-portrait
 *     SCREENSHOT_THEME=light npm run capture -- 12-layouts --project=kiosk-portrait-light
 *
 *   any local stack with a demo family (no real data), e.g. one seeded with DEMO01:
 *     BASE_URL=http://localhost:3000 KINBOARD_JOIN_CODE=DEMO01 \
 *       KINBOARD_DB_CONTAINER=<your local database container> KINBOARD_DB_USER=<its superuser> \
 *       npm run capture -- 12-layouts --project=kiosk-portrait
 *
 * Environment:
 *   BASE_URL                the app (playwright.config.ts; default http://localhost:3201)
 *   KINBOARD_JOIN_CODE      the family's join code (default: read from the demo database)
 *   KINBOARD_DB_CONTAINER   the database container (default kinboard-demo-db)
 *   KINBOARD_DB_USER        its superuser (default postgres)
 *   KINBOARD_SETTINGS_PIN   the family's settings PIN, if it has one
 *   UI_LANG                 the UI language: de (default), en or fr
 *
 * The database is used only for what a parent does by hand on the screen
 * itself (marking it a kiosk), the screensaver's timeout for the shot, and the
 * events; everything about layouts goes through the API like the app.
 *
 * What it creates (layout and event ids) and what it changes (the defaults,
 * the screensaver setting, dismissed timers, each as it was before) is kept
 * in a state file in the system's temp directory while it runs, so a run that
 * died is cleaned up by the next one; only those ids are removed, never a
 * family's own layout of the same name. The designed screensaver is shot once:
 * it is dark in either theme.
 */

// A dev server compiles each route on its first visit; the editor alone can take a minute.
test.describe.configure({ mode: "serial", timeout: 180_000 });

const BASE = process.env.BASE_URL || "http://localhost:3201";
const CODE = process.env.KINBOARD_JOIN_CODE || getDemoJoinCode();
const DB = process.env.KINBOARD_DB_CONTAINER || "kinboard-demo-db";
const DB_USER = process.env.KINBOARD_DB_USER || "postgres";
const PIN = process.env.KINBOARD_SETTINGS_PIN || "";
const UI_LANG = process.env.UI_LANG || "de";
const UI_LOCALE = ({ de: "de-DE", en: "en-US", fr: "fr-FR" } as Record<string, string>)[UI_LANG];
if (!UI_LOCALE) throw new Error(`UI_LANG=${UI_LANG}: expected de, en or fr`);
/** German demo text, or English for any other UI language. */
const say = (de: string, en: string) => (UI_LANG === "de" ? de : en);
/** An image's name: the German UI's as it is, any other with its language. */
const shot = (name: string) => (UI_LANG === "de" ? name : `${name}-${UI_LANG}`);
/** Joined screens carry this hardware id prefix, so a failed run can be cleaned up by the next. */
const HW = "wiki-layouts-";
const DESK = { width: 1440, height: 900 };
const PORTRAIT = { width: 1080, height: 1920 };

const psql = (sql: string) =>
  execFileSync("docker", ["exec", "-i", DB, "psql", "-U", DB_USER, "-d", "postgres", "-tA", "-v", "ON_ERROR_STOP=1"], {
    input: sql,
    encoding: "utf8",
  }).trim();
const q = (v: string) => `'${v.replace(/'/g, "''")}'`;

interface Joined {
  api: APIRequestContext;
  family: Record<string, unknown>;
  device: { id: string } & Record<string, unknown>;
}

let familyId = "";
let laptop: Joined;
let kitchen: Joined;
let hall: Joined;
let kitchenLayout = "";

/** What this run created and what it found before changing it. A saved value of "" means the row did not exist; null, not read yet. */
interface State {
  familyId: string;
  layoutIds: string[];
  eventIds: string[];
  savedDefaults: string | null;
  savedSaver: string | null;
  ringing: string;
}
let state: State;
const stateFile = (fam: string) => joinPath(tmpdir(), `kinboard-wiki-12-layouts-${fam}.json`);
const saveState = () => writeFileSync(stateFile(state.familyId), JSON.stringify(state));

async function join(name: string): Promise<Joined> {
  // A session of its own, not the bootstrap's storageState.json (which the
  // project would otherwise load, and which a local stack does not have).
  const api = await pwRequest.newContext({ baseURL: BASE, storageState: { cookies: [], origins: [] } });
  const res = await api.post("/api/session/join", { data: { joinCode: CODE, deviceName: name, hardwareId: `${HW}${name}` } });
  expect(res.ok(), await res.text()).toBe(true);
  const body = await res.json();
  if (PIN) {
    const unlock = await api.post("/api/pin", { data: { family_id: body.family.id, action: "verify", pin: PIN } });
    expect(unlock.ok(), "KINBOARD_SETTINGS_PIN was not accepted").toBe(true);
  }
  return { api, family: body.family, device: body.device };
}

/** Removes what a run created and puts back what it changed; every step runs, and the first failure is thrown last. */
function cleanUp(st: State) {
  const fam = q(st.familyId);
  const errors: unknown[] = [];
  const step = (sql: string) => {
    try { psql(sql); } catch (e) { errors.push(e); }
  };
  step(`BEGIN; SET LOCAL session_replication_role = replica;
    DELETE FROM devices WHERE hardware_id LIKE '${HW}%' AND family_id = ${fam};
    COMMIT;`);
  if (st.eventIds.length) {
    step(`BEGIN; SET LOCAL session_replication_role = replica;
      DELETE FROM events WHERE id IN (${st.eventIds.map(q).join(",")});
      COMMIT;`);
  }
  if (st.layoutIds.length) step(`DELETE FROM layouts WHERE family_id = ${fam} AND id IN (${st.layoutIds.map(q).join(",")})`);
  const restore = (key: string, saved: string | null) => {
    if (saved === null) return;
    step(saved
      ? `INSERT INTO settings (family_id, key, value) VALUES (${fam}, ${q(key)}, ${q(saved)}::jsonb)
           ON CONFLICT (family_id, key) DO UPDATE SET value = EXCLUDED.value`
      : `DELETE FROM settings WHERE family_id = ${fam} AND key = ${q(key)}`);
  };
  restore("layout_defaults", st.savedDefaults);
  restore("screensaver", st.savedSaver);
  if (st.ringing) step(`UPDATE timers SET dismissed_at = NULL WHERE family_id = ${fam} AND id IN (${st.ringing.split(",").map(q).join(",")})`);
  if (errors.length) throw errors[0];
}

/** A browser that is one of the joined devices: its session plus the client's stored state, in UI_LANG. */
async function open(browser: Browser, who: Joined, path: string, viewport: { width: number; height: number }, kiosk = false): Promise<Page> {
  const ctx = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    serviceWorkers: "block",
    reducedMotion: "reduce",
    locale: UI_LOCALE,
    storageState: await who.api.storageState(),
  });
  await ctx.addCookies([
    {
      name: "family-calendar-storage",
      value: encodeURIComponent(JSON.stringify({ state: { family: who.family, device: { ...who.device, is_kiosk: kiosk } }, version: 0 })),
      url: BASE,
    },
    { name: "NEXT_LOCALE", value: UI_LANG, url: BASE },
  ]);
  const page = await ctx.newPage();
  await pinClockToSchoolDay(page);
  await stub(page);
  await setTheme(page, kiosk ? "dark" : SCREENSHOT_THEME);
  await killAnimations(page);
  await page.addInitScript(() => {
    try { sessionStorage.setItem("kinboard_settings_unlock", "unlocked"); } catch { /* ignore */ }
    // The dev server's indicator is not part of the app.
    const hide = () => {
      const el = document.createElement("style");
      el.textContent = "nextjs-portal{display:none!important}";
      document.head.appendChild(el);
    };
    if (document.head) hide();
    else document.addEventListener("DOMContentLoaded", hide);
  });
  await page.goto(path, { waitUntil: "domcontentloaded" });
  return page;
}

/** Believable weather and news, so the widgets show what a family's would. */
async function stub(page: Page) {
  const now = captureMoment().getTime();
  const slot = 3 * 3600e3;
  const hourly = Array.from({ length: 8 }, (_, i) => {
    const at = Math.floor(now / slot) * slot + (i + 1) * slot;
    const d = new Date(at);
    const cond = ["Clouds", "Rain", "Clouds", "Clear", "Clear", "Clouds", "Rain", "Clouds"][i];
    return {
      time: `${String(d.getHours()).padStart(2, "0")}:00`, temp: [6, 7, 5, 3, 2, 4, 6, 7][i], condition: cond, conditionMain: cond,
      conditionIcon: cond === "Rain" ? "10d" : cond === "Clear" ? "01d" : "03d", precipProbability: [10, 70, 30, 0, 0, 10, 60, 20][i], windSpeed: 12, at,
    };
  });
  await page.route(/\/api\/weather\/forecast/, (r) =>
    r.fulfill({ json: { location: "Hamburg", coords: { lat: 53.55, lon: 10 }, timezone: 3600, daily: [], hourly, units: "metric" } }));
  await page.route(/\/api\/weather(\?|$)/, (r) =>
    r.fulfill({ json: { temp: 6, feelsLike: 3, condition: say("Bewölkt", "Cloudy"), conditionMain: "Clouds", conditionIcon: "03d", humidity: 80, windSpeed: 14, location: "Hamburg", high: 8, low: 2, visibility: 9000, sunrise: "07:48", sunset: "16:12", timezone: 3600 } }));
  const news = (UI_LANG === "de" ? [
    ["Neue Radwege in der Innenstadt sollen bis zum Frühjahr fertig sein", "Lokal"],
    ["Stadtbibliothek verlängert Öffnungszeiten am Samstag", "Kultur"],
    ["Wochenmarkt bekommt drei neue Stände", "Lokal"],
    ["Wetterdienst erwartet ein mildes Wochenende", "Wetter"],
    ["Schwimmbad im Stadtpark öffnet nach der Sanierung wieder", "Lokal"],
  ] : [
    ["New cycle lanes downtown due to be finished by spring", "Local"],
    ["City library extends its Saturday opening hours", "Culture"],
    ["Farmers' market gets three new stalls", "Local"],
    ["Forecasters expect a mild weekend", "Weather"],
    ["Park swimming pool reopens after renovation", "Local"],
  ]).map(([title, category], i) => ({
    title, link: `https://example.org/news/${i}`, pubDate: new Date(now - (i + 1) * 40 * 60e3).toUTCString(),
    description: title, category, source: "demo", sourceName: say("Stadtanzeiger", "City Herald"),
  }));
  await page.route(/\/api\/news\?/, (r) => r.fulfill({ json: { news } }));
  await page.route(/\/api\/homeassistant\//, (r) => r.fulfill({ json: { entities: [] } }));
}

test.beforeAll(async () => {
  test.setTimeout(120_000);
  familyId = psql(`SELECT id FROM families WHERE join_code = ${q(CODE)}`);
  expect(familyId, `no family with join code ${CODE}`).not.toBe("");
  // A run that died left its state behind: undo it first, so what is read
  // below is the family's own state, not that run's.
  let stale: string[] = [];
  if (existsSync(stateFile(familyId))) {
    const old = JSON.parse(readFileSync(stateFile(familyId), "utf8")) as State;
    stale = old.layoutIds;
    cleanUp(old);
    unlinkSync(stateFile(familyId));
  }
  // Read before anything is created. Defaults that still point at a layout of
  // an earlier run were not the family's.
  let savedDefaults = psql(`SELECT value::text FROM settings WHERE family_id = ${q(familyId)} AND key = 'layout_defaults'`);
  if (savedDefaults && stale.some((id) => savedDefaults.includes(id))) savedDefaults = "";
  state = {
    familyId,
    layoutIds: [],
    eventIds: [],
    savedDefaults,
    savedSaver: psql(`SELECT value::text FROM settings WHERE family_id = ${q(familyId)} AND key = 'screensaver'`),
    // A timer that has run out keeps the screensaver away; those are
    // dismissed for the shot and put back afterwards.
    ringing: psql(`SELECT string_agg(id::text, ',') FROM timers WHERE family_id = ${q(familyId)} AND dismissed_at IS NULL AND paused_at IS NULL
      AND started_at + (duration_seconds + COALESCE(paused_seconds, 0)) * interval '1 second' < now() + interval '1 hour'`),
  };
  saveState();

  laptop = await join("Laptop");
  kitchen = await join(say("Küche", "Kitchen"));
  hall = await join(say("Flur", "Hall"));
  psql(`UPDATE devices SET is_kiosk = true WHERE id IN (${q(kitchen.device.id)}, ${q(hall.device.id)})`);
  // Each wall screen reports its size, as it does on its check-in.
  for (const [who, w, h] of [[kitchen, 1080, 1920], [hall, 1920, 1080]] as const) {
    const res = await who.api.post("/api/screen", { data: { viewportWidth: w, viewportHeight: h, screenWidth: w, screenHeight: h, pixelRatio: 1 } });
    expect(res.ok(), await res.text()).toBe(true);
  }

  const create = async (name: string, width: number, height: number) => {
    const res = await laptop.api.post("/api/layouts", { data: { grid: 48, name, width, height, from: "builtin" } });
    expect(res.status(), await res.text()).toBe(201);
    const id = (await res.json()).layout.id as string;
    state.layoutIds.push(id);
    saveState();
    return id;
  };
  kitchenLayout = await create(say("Küche hochkant", "Kitchen portrait"), 1080, 1920);
  const hallLayout = await create(say("Flur quer", "Hall landscape"), 1920, 1080);
  // The built-in arrangement, made a family's own: the clock larger and the
  // date beside it, the events wider.
  const kitchenRow = await (await laptop.api.get("/api/layouts")).json();
  const k = kitchenRow.layouts.find((l: { id: string }) => l.id === kitchenLayout);
  const items = (k.screensaver as Array<{ widget: string; text: string }>).map((i) =>
    i.widget === "clock" || i.widget === "events" ? { ...i, text: "L" } : i);
  const patched = await laptop.api.patch(`/api/layouts/${kitchenLayout}`, { data: { grid: 48, screensaver: items, updated_at: k.updated_at } });
  expect(patched.status(), await patched.text()).toBe(200);

  for (const [who, id] of [[kitchen, kitchenLayout], [hall, hallLayout]] as const) {
    const res = await laptop.api.put(`/api/devices/${who.device.id}/layout`, { data: { layout_id: id } });
    expect(res.status(), await res.text()).toBe(200);
  }
  const defaults = await laptop.api.put("/api/layouts/defaults", { data: { portrait: kitchenLayout, landscape: hallLayout } });
  expect(defaults.status(), await defaults.text()).toBe(200);

  // Events of the coming days, so the lists have something to show.
  const calendar = psql(`SELECT id FROM calendars WHERE family_id = ${q(familyId)} ORDER BY created_at LIMIT 1`);
  if (calendar) {
    const out = psql(`INSERT INTO events (calendar_id, title, start_at, end_at) VALUES
      (${q(calendar)}, ${q(say("Fußballtraining", "Football practice"))}, (${DAY})::timestamp AT TIME ZONE 'Europe/Berlin' + interval '1 day 16 hours', (${DAY})::timestamp AT TIME ZONE 'Europe/Berlin' + interval '1 day 17 hours 30 minutes'),
      (${q(calendar)}, ${q(say("Zahnarzt Kontrolle", "Dentist check-up"))}, (${DAY})::timestamp AT TIME ZONE 'Europe/Berlin' + interval '2 days 9 hours', (${DAY})::timestamp AT TIME ZONE 'Europe/Berlin' + interval '2 days 10 hours'),
      (${q(calendar)}, ${q(say("Elternabend Klasse 3b", "Parents' evening, class 3b"))}, (${DAY})::timestamp AT TIME ZONE 'Europe/Berlin' + interval '3 days 19 hours', (${DAY})::timestamp AT TIME ZONE 'Europe/Berlin' + interval '3 days 21 hours'),
      (${q(calendar)}, ${q(say("Schwimmkurs", "Swimming lesson"))}, (${DAY})::timestamp AT TIME ZONE 'Europe/Berlin' + interval '5 days 15 hours', (${DAY})::timestamp AT TIME ZONE 'Europe/Berlin' + interval '5 days 16 hours')
      RETURNING id`);
    state.eventIds.push(...out.split("\n").filter((l) => /^[0-9a-f-]{36}$/.test(l)));
    saveState();
  }
});

test.afterAll(async () => {
  if (!state) return;
  // Through the API first, as a parent would: that also empties a default slot.
  for (const id of state.layoutIds) await laptop?.api.delete(`/api/layouts/${id}`).catch(() => {});
  cleanUp(state);
  unlinkSync(stateFile(state.familyId));
  for (const who of [laptop, kitchen, hall]) await who?.api.dispose();
});

test("editor → layouts-editor.png", async ({ browser }) => {
  const page = await open(browser, laptop, `/settings/layouts/${kitchenLayout}`, DESK);
  await expect(page.getByTestId("editor-canvas")).toBeVisible({ timeout: 60_000 });
  await waitForReady(page);
  await page.locator("[data-editor-item=events]").click();
  await expect(page.getByTestId("inspector")).toBeVisible();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(1500);
  await snap(page, shot("layouts-editor"));
  await page.context().close();
});

test("editor, three boxes selected → layouts-editor-arrange.png", async ({ browser }) => {
  const page = await open(browser, laptop, `/settings/layouts/${kitchenLayout}`, DESK);
  await expect(page.getByTestId("editor-canvas")).toBeVisible({ timeout: 60_000 });
  await waitForReady(page);
  // The grid as dots (the default, but a browser may remember another choice).
  await page.getByTestId("editor-grid-display").click();
  await page.getByTestId("editor-grid-display-dots").click();
  // Shift+click adds a box to the selection, as a parent would pick them.
  await page.locator("[data-editor-item=news]").click();
  await page.locator("[data-editor-item=weatherNow]").click({ modifiers: ["Shift"] });
  await page.locator("[data-editor-item=forecast]").click({ modifiers: ["Shift"] });
  await expect(page.getByTestId("inspector-arrange")).toBeVisible();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(1500);
  await snap(page, shot("layouts-editor-arrange"));
  await page.context().close();
});

test("Settings → Layouts → settings-layouts.png", async ({ browser }) => {
  const page = await open(browser, laptop, "/settings/layouts", DESK);
  await expect(page.getByTestId("layouts-list")).toHaveAttribute("aria-busy", "false", { timeout: 60_000 });
  await waitForReady(page);
  await snap(page, shot("settings-layouts"));
  await page.context().close();
});

test("Settings → Devices → settings-devices-layout.png", async ({ browser }) => {
  const page = await open(browser, laptop, "/settings/devices", DESK);
  const row = page.locator(`[data-device-id="${kitchen.device.id}"]`);
  await expect(row.getByTestId("device-layout")).toBeVisible({ timeout: 60_000 });
  await waitForReady(page);
  await row.scrollIntoViewIfNeeded();
  const box = (await row.boundingBox())!;
  const pad = 16;
  await page.screenshot({
    path: snapPath(shot("settings-devices-layout")),
    clip: { x: Math.max(0, box.x - pad), y: Math.max(0, box.y - pad), width: box.width + 2 * pad, height: box.height + 2 * pad },
  });
  await page.context().close();
});

test("designed screensaver → screensaver-designed.png", async ({ browser }) => {
  test.skip(SCREENSHOT_THEME === "light", "the screensaver is dark in either theme: one image");
  const saver = state.savedSaver ? JSON.parse(state.savedSaver) : {};
  psql(`INSERT INTO settings (family_id, key, value) VALUES (${q(familyId)}, 'screensaver', ${q(JSON.stringify({ ...saver, screensaverTimeout: 2, showNews: true, showForecast: true, weatherEffects: false }))}::jsonb)
    ON CONFLICT (family_id, key) DO UPDATE SET value = EXCLUDED.value`);
  if (state.ringing) psql(`UPDATE timers SET dismissed_at = now() WHERE id IN (${state.ringing.split(",").map(q).join(",")})`);
  // Both put back by cleanUp (also by the next run, should this one die).
  const page = await open(browser, kitchen, "/", PORTRAIT, true);
  // With the clock pinned to the capture day, the family's real messages and
  // timers carry later dates and read as "just arrived", which (rightly) holds
  // the idle screensaver off. Ask for it the way Settings -> Screensaver's
  // Preview button does (lib/screensaver-gate.ts): same screen, same layout.
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(3000);
  await page.evaluate(() => window.dispatchEvent(new Event("kinboard:preview-screensaver")));
  await page.waitForSelector("[data-layout-item=clock]", { timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(3000);
  await snap(page, shot("screensaver-designed"));
  await page.context().close();
});

test("a copy for 1920×1080 → layouts-copy-landscape.png", async ({ browser }) => {
  const page = await open(browser, laptop, `/settings/layouts/${kitchenLayout}`, DESK);
  await expect(page.getByTestId("editor-canvas")).toBeVisible({ timeout: 60_000 });
  await page.getByTestId("screen-picker").click();
  await page.getByRole("option", { name: /Full HD (quer|landscape) [–—] 1920×1080/ }).click();
  await expect(page.getByTestId("preview-readonly")).toBeVisible();
  await page.getByTestId("editor-copy").click();
  await page.getByTestId("copy-name").fill(say("Küche quer", "Kitchen landscape"));
  await page.getByTestId("copy-create").click();
  await page.waitForURL((u) => /\/settings\/layouts\/[0-9a-f-]{36}$/.test(u.pathname) && !u.pathname.endsWith(kitchenLayout), { timeout: 30_000 });
  state.layoutIds.push(page.url().split("/").pop()!);
  saveState();
  await expect(page.getByTestId("editor-canvas")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId("editor-canvas")).toHaveAttribute("data-width", "1920");
  // The copy names what it left out (the birthdays, for the built-in portrait).
  await expect(page.getByTestId("editor-copy-dropped")).toBeVisible({ timeout: 30_000 });
  await waitForReady(page);
  await page.waitForTimeout(1500);
  await snap(page, shot("layouts-copy-landscape"));
  await page.context().close();
});

/** Where snap() would put an image of this name, for a clipped shot. */
function snapPath(name: string): string {
  const themed = SCREENSHOT_THEME === "light" ? `${name}-light` : name;
  return new URL(`../../images/${themed}.png`, import.meta.url).pathname;
}
