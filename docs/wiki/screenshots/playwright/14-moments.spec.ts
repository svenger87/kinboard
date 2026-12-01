import { test, expect, request as pwRequest, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DB_CONTAINER, IMAGES_DIR, gotoRetry, killAnimations, prepare, setTheme, waitForReady } from "./helpers";
// @ts-expect-error plain ESM module shared with the node scripts
import { captureMoment } from "../scripts/capture-date.mjs";
// @ts-expect-error plain ESM module shared with the node scripts
import { rewardLanguageProblems } from "../scripts/rewards-catalogue.mjs";

/**
 * The landing page's "moments": what the wall does beyond showing the day.
 * Every state is the app's own -- settings as the settings pages store them,
 * weather from the weather mock, a message sent the way a phone sends one,
 * two assistants connected through the real OAuth flow and a pocket-money
 * request made through the real MCP endpoint -- and nothing seasonal leaks
 * into another shot: each test switches on what it needs and the last one
 * puts the neutral settings back.
 *
 *   landing/ (LANDING_DIR)       every file below (en and de where it says {en,de})
 *   images/                      the festival and weather shots the wiki shows
 *
 * Run (the webapp from scripts/5b-webapp.sh, bootstrap first):
 *   npm run capture -- --project=moments
 * MOMENTS=walk,loop,rain,snow,christmas,easter,message,assistants,rewards,languages,barcode
 * limits it; REWARDS_LANGS=de limits the rewards shots to one language.
 */
test.describe.configure({ mode: "serial", timeout: 600_000 });

const BASE = process.env.BASE_URL || "http://localhost:3201";
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
// The landing page's set lives in the landing repo, not here: copy it there.
const LANDING_DIR = process.env.LANDING_DIR || path.resolve(ROOT, "out", "landing");
const ONLY = (process.env.MOMENTS ?? "").split(",").filter(Boolean);
const want = (name: string) => ONLY.length === 0 || ONLY.includes(name);

const PHONE = { viewport: { width: 402, height: 874 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" };
const WALL = (width: number, height: number) => ({ viewport: { width, height }, deviceScaleFactor: 1, hasTouch: true });
const PORTRAIT = WALL(1080, 1920);
const LANDSCAPE = WALL(1920, 1080);

/* ------------------------------------------------------------------ database */

function psql(sql: string): string {
  const r = spawnSync("docker", ["exec", "-i", DB_CONTAINER, "psql", "-U", "postgres", "-d", "postgres", "-tA", "-v", "ON_ERROR_STOP=1"], { input: sql, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`psql: ${r.stderr}`);
  return r.stdout.trim();
}
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const familyId = () => psql("SELECT id FROM public.families LIMIT 1");
/** A family setting, stored as the settings pages store it (one row per key). */
function setSetting(key: string, value: unknown) {
  psql(`INSERT INTO public.settings (family_id, key, value) VALUES (${lit(familyId())}, ${lit(key)}, ${lit(JSON.stringify(value))}::jsonb)
        ON CONFLICT (family_id, key) DO UPDATE SET value = EXCLUDED.value;`);
}
function getSetting(key: string): unknown {
  const v = psql(`SELECT value::text FROM public.settings WHERE key = ${lit(key)} LIMIT 1`);
  return v ? JSON.parse(v) : null;
}
/** Todos and meal plans dated from `day`, festivals and weather effects off (4b-seed-extras.mjs). */
function seedFor(day: string | null, lang?: "de" | "en") {
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "4b-seed-extras.mjs")], {
    env: { ...process.env, ...(day ? { CAPTURE_DATE: day } : {}), ...(lang ? { CAPTURE_LANG: lang } : {}) }, stdio: "pipe",
  });
}

/* ------------------------------------------------------------------- weather */

const BERLIN = { type: "coordinates", lat: 52.52, lon: 13.405, city: "Berlin" };
/**
 * The weather mock's condition, and a place the webapp has not cached yet
 * (it keeps a place's weather for ten minutes): a few metres north of Berlin
 * per condition. The city stays "Berlin".
 */
async function weather(condition: "default" | "rain" | "snow") {
  const r = await fetch(`http://127.0.0.1:8125/__condition?set=${condition}`, { method: "POST" });
  if (!r.ok) throw new Error(`weather mock: ${r.status}`);
  const nudge = { default: 0, rain: 0.0011, snow: 0.0023 }[condition];
  setSetting("weather_location", { ...BERLIN, lat: +(BERLIN.lat + nudge).toFixed(4) });
}
const WEATHER_EFFECTS_ON = { enabled: true, intensity: "normal" };

/* ------------------------------------------------------------------- browser */

type Shot = { lang: string; theme?: "light" | "dark"; form: object; at?: Date; motion?: "full" | "reduce"; video?: string };

async function open(browser: Browser, o: Shot): Promise<{ ctx: BrowserContext; page: Page }> {
  const locale = { de: "de-DE", fr: "fr-FR", zh: "zh-CN" }[o.lang] ?? "en-US";
  const ctx = await browser.newContext({
    ...o.form, storageState: "./playwright/storageState.json", serviceWorkers: "block",
    reducedMotion: o.motion === "full" ? "no-preference" : "reduce", locale, timezoneId: "Europe/Berlin",
    ...(o.video ? { recordVideo: { dir: o.video, size: (o.form as { viewport: { width: number; height: number } }).viewport } } : {}),
  });
  await ctx.addCookies([
    { name: "NEXT_LOCALE", value: o.lang, url: BASE },
    { name: "shopping-pwa-prompt-dismissed", value: "true", url: BASE },
  ]);
  const page = await ctx.newPage();
  await page.clock.install({ time: o.at ?? captureMoment() });
  await page.clock.resume();
  await setTheme(page, o.theme ?? "dark");
  // Moving creatures need their animations; everything else is shot still.
  if (o.motion !== "full") await killAnimations(page);
  await prepare(page);
  return { ctx, page };
}

async function home(page: Page) {
  await gotoRetry(page, "/");
  await waitForReady(page);
  await page.waitForFunction(() => document.querySelectorAll(".animate-spin").length === 0, null, { timeout: 30_000 }).catch(() => {});
  expect(page.url()).not.toContain("/join");
}

/** Home with its cards filled in: a slow first load is loaded again. */
async function settledHome(page: Page) {
  for (let attempt = 1; ; attempt++) {
    await home(page);
    // the populated portrait Home has well over 1,000 characters of text
    const text = await page.locator("main").innerText().catch(() => "");
    if (text.length > 700) return;
    if (attempt >= 3) throw new Error("Home did not finish loading");
    console.log(`  (Home not settled, attempt ${attempt} — loading it again)`);
  }
}

async function save(page: Page, file: string, clip?: { x: number; y: number; width: number; height: number }, scale: "css" | "device" = "device") {
  mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({ path: file, type: "png", scale, ...(clip ? { clip } : {}) });
  console.log(`  ${path.relative(process.cwd(), file)}`);
}
const landing = (name: string) => path.join(LANDING_DIR, name);
const wiki = (name: string) => path.join(IMAGES_DIR, name);

/** The creatures are on the floor and have taken a few steps. */
async function creaturesOnFloor(page: Page) {
  await page.waitForFunction(() => document.querySelectorAll("[data-roamer], [data-creature-floor] *").length > 0, null, { timeout: 30_000 }).catch(() => {});
}

/* ------------------------------------------------------- the neutral settings */

const neutral = {
  creaturesOnHome: getSetting("creatures_on_home"),
  festivals: getSetting("festivals") as { enabled: boolean; chosen: string[] | null } | null,
  widgets: getSetting("widget_visibility") as Record<string, boolean> | null,
};
function restoreNeutral() {
  seedFor(null); // festivals + weather effects off, today = the neutral day
  setSetting("creatures_on_home", neutral.creaturesOnHome ?? false);
  if (neutral.widgets) setSetting("widget_visibility", neutral.widgets);
}

test.beforeAll(async () => {
  setSetting("creatures_on_home", false);
  await weather("default");
});
test.afterAll(async () => {
  restoreNeutral();
  await weather("default");
  console.log("  neutral settings restored: festivals off, weather effects off, creatures on Home as before, mild weather");
});

/* ------------------------------------------------------------------ creatures */

test("creatures walking along the bottom of landscape Home", async ({ browser }) => {
  test.skip(!want("walk"));
  setSetting("creatures_on_home", true);
  for (const lang of ["en", "de"]) {
    const { ctx, page } = await open(browser, { lang, form: LANDSCAPE, motion: "full" });
    await home(page);
    await creaturesOnFloor(page);
    await page.waitForTimeout(6000); // a few steps away from their spots
    await save(page, landing(`moments-creatures-walk-${lang}.png`));
    await ctx.close();
  }
  setSetting("creatures_on_home", false);
});

/**
 * The loop: frames from the page's own clock, paused and stepped 1/25 s at a
 * time, so the walk is smooth however long a screenshot takes. Cropped to the
 * bottom 40 %; scripts/encode-loop.sh turns the frames into WebM and MP4.
 */
test("creature loop frames", async ({ browser }) => {
  test.skip(!want("loop"));
  setSetting("creatures_on_home", true);
  const { ctx, page } = await open(browser, { lang: "en", form: LANDSCAPE, motion: "full" });
  await home(page);
  await creaturesOnFloor(page);
  await page.waitForTimeout(4000);
  const frames = process.env.LOOP_FRAMES_DIR || mkdtempSync(path.join(tmpdir(), "creature-loop-"));
  rmSync(frames, { recursive: true, force: true });
  mkdirSync(frames, { recursive: true });
  const fps = 25, seconds = Number(process.env.LOOP_SECONDS || 7);
  const clip = { x: 0, y: Math.round(1080 * 0.6), width: 1920, height: Math.round(1080 * 0.4) };
  await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 1000));
  for (let i = 0; i < fps * seconds; i++) {
    await page.clock.runFor(1000 / fps);
    await page.screenshot({ path: path.join(frames, `f${String(i).padStart(4, "0")}.png`), clip });
  }
  await save(page, landing("moments-creatures-loop-poster.png"), clip);
  writeFileSync(path.join(frames, "fps"), String(fps));
  console.log(`  ${fps * seconds} frames in ${frames}`);
  await ctx.close();
  setSetting("creatures_on_home", false);
});

/* -------------------------------------------------------------------- weather */

for (const [cond, file] of [["rain", "moments-rain-umbrella.png"], ["snow", "moments-snow-cap.png"]] as const) {
  test(`creatures in the ${cond}`, async ({ browser }) => {
    test.skip(!want(cond));
    setSetting("creatures_on_home", true);
    setSetting("weather_effects", { ...(getSetting("weather_effects") as object), ...WEATHER_EFFECTS_ON });
    await weather(cond);
    // Twice the pixels: the wiki's crop shows the umbrellas and caps up close.
    const { ctx, page } = await open(browser, { lang: "en", form: { ...LANDSCAPE, deviceScaleFactor: 2 }, motion: "full" });
    await home(page);
    await creaturesOnFloor(page);
    // Snow settles on a creature standing still in 12 s, walking in about 35.
    await page.waitForTimeout(cond === "snow" ? 40_000 : 8000);
    await save(page, landing(file), undefined, "css");
    await save(page, wiki(file.replace("moments-", "creatures-weather-")), { x: 0, y: 670, width: 1920, height: 410 });
    await ctx.close();
    setSetting("weather_effects", { ...(getSetting("weather_effects") as object), enabled: false });
    setSetting("creatures_on_home", false);
    await weather("default");
  });
}

/* ------------------------------------------------------------------ festivals */

for (const [festival, day] of [["christmas", "2026-12-24"], ["easter", "2027-03-28"]] as const) {
  test(`${festival} on the portrait wall`, async ({ browser }) => {
    test.skip(!want(festival));
    seedFor(day); // today's todos and meals on that day; festivals off again
    // The family's own list of festivals, switched on; the creatures show their costumes.
    setSetting("festivals", { enabled: true, chosen: neutral.festivals?.chosen ?? null });
    setSetting("creatures_on_home", true);
    const [y, m, d] = day.split("-").map(Number);
    for (const lang of ["en", "de"]) {
      const { ctx, page } = await open(browser, { lang, form: PORTRAIT, at: new Date(y, m - 1, d, 10, 30) });
      await home(page);
      await page.waitForFunction((f) => document.documentElement.dataset.festival === f, festival, { timeout: 30_000 });
      await page.waitForTimeout(2000);
      await save(page, landing(`moments-festival-${festival}-${lang}.png`));
      if (lang === "en") await save(page, wiki(`festival-${festival}-portrait.png`));
      await ctx.close();
    }
    restoreNeutral();
  });
}

/* -------------------------------------------------------- a message takes over */

test("a family message takes over the wall", async ({ browser }) => {
  test.skip(!want("message"));
  // Sent from a phone, as the phone's message sheet sends it: the wall that
  // did not send it shows it full-screen for its first minute.
  const phone = await pwRequest.newContext({ baseURL: BASE, storageState: { cookies: [], origins: [] } });
  const joined = await phone.post("/api/session/join", { data: { joinCode: psql("SELECT join_code FROM public.families LIMIT 1"), deviceName: "Handy", hardwareId: "wiki-shots-phone" } });
  expect(joined.ok(), await joined.text()).toBe(true);
  // The wall shows messages only with the Messages widget on (Settings -> Widgets).
  setSetting("widget_visibility", { ...(neutral.widgets ?? {}), messages: true });
  const text = { en: "Dinner's ready in 10 minutes. Please wash your hands! 🍝", de: "Essen ist in 10 Minuten fertig. Bitte Hände waschen! 🍝" };
  for (const lang of ["en", "de"] as const) {
    const { ctx, page } = await open(browser, { lang, form: PORTRAIT });
    await home(page);
    const sent = await phone.post("/api/messages", { data: { family_id: familyId(), body: text[lang] } });
    expect(sent.ok(), await sent.text()).toBe(true);
    await page.locator("[data-message-takeover]").waitFor({ timeout: 30_000 });
    await page.waitForTimeout(1500);
    await save(page, landing(`wall-message-takeover-${lang}.png`));
    await ctx.close();
    // Read on the wall: off the board, so the next language starts clean.
    psql(`DELETE FROM public.messages WHERE body = ${lit(text[lang])};`);
  }
  await phone.dispose();
  if (neutral.widgets) setSetting("widget_visibility", neutral.widgets);
});

/* ------------------------------------------------------------ AI assistants */

const PIN = "2468";
/**
 * Where each assistant's own OAuth flow returns to. The page names a
 * connection by the client's name and its redirect host; page.route catches
 * the redirect, so nothing is sent there.
 */
const REDIRECTS: Record<string, string> = {
  ChatGPT: "https://chatgpt.com/connector_platform_oauth_redirect",
  Claude: "https://claude.ai/api/mcp/auth_callback",
};
const tokens: Record<string, string> = {};

/**
 * Connects an assistant the way one connects itself: dynamic client
 * registration, an authorization request with PKCE, the consent page on the
 * wall (the PIN, the scopes it asked for), the code for a token. The token is
 * kept in memory for this run only.
 */
async function connect(browser: Browser, clientName: string, scopes: string) {
  const REDIRECT = REDIRECTS[clientName];
  const api = await pwRequest.newContext({ baseURL: BASE, storageState: { cookies: [], origins: [] } });
  const reg = await api.post("/api/oauth/register", { data: { client_name: clientName, redirect_uris: [REDIRECT] } });
  expect(reg.ok(), await reg.text()).toBe(true);
  const clientId = (await reg.json()).client_id as string;
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const resource = `${BASE}/api/mcp`;
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge,
    code_challenge_method: "S256", scope: scopes, state: randomBytes(8).toString("hex"), resource });

  const { ctx, page } = await open(browser, { lang: "en", form: PORTRAIT });
  let code = "";
  await page.route(`${new URL(REDIRECT).origin}/**`, (r) => { code = new URL(r.request().url()).searchParams.get("code") ?? ""; return r.fulfill({ body: "ok" }); });
  await gotoRetry(page, `/api/oauth/authorize?${q}`);
  await page.waitForURL(/\/oauth\/consent\//, { timeout: 60_000 });
  const newPin = page.locator("#consent-new-pin");
  await page.locator("#consent-new-pin, #consent-pin").first().waitFor({ timeout: 60_000 });
  if (await newPin.isVisible()) {
    await newPin.fill(PIN);
    await page.locator("#consent-confirm-pin").fill(PIN);
  } else {
    await page.locator("#consent-pin").fill(PIN);
  }
  await page.getByRole("button", { name: /^(allow|approve|connect|erlauben|verbinden)/i }).last().click();
  await expect.poll(() => code, { timeout: 30_000 }).not.toBe("");
  await ctx.close();

  const tok = await api.post("/api/oauth/token", { form: { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT, resource } });
  expect(tok.ok(), await tok.text()).toBe(true);
  tokens[clientName] = (await tok.json()).access_token;
  await api.dispose();
}

/** One MCP tool call over the streamable HTTP endpoint, as an assistant makes it. */
async function mcp(clientName: string, name: string, args: object) {
  const r = await fetch(`${BASE}/api/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokens[clientName]}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`mcp ${name}: ${r.status} ${text.slice(0, 300)}`);
  return text;
}

/** The settings PIN, typed into the settings page's own PIN screen, until `ready` shows. */
async function unlockSettings(page: Page, ready: string) {
  const first = page.getByRole("textbox", { name: /^(digit|ziffer) 1$/i });
  const until = Date.now() + 90_000;
  while (Date.now() < until) {
    if (await page.locator(ready).isVisible().catch(() => false)) return;
    if (await first.isVisible().catch(() => false)) {
      await page.waitForTimeout(1000); // hydrated, so the digits are taken
      await first.click();
      await page.keyboard.type(PIN, { delay: 120 });
      await page.waitForTimeout(3000);
      continue;
    }
    await page.waitForTimeout(1000);
  }
  throw new Error("settings did not unlock");
}

test("AI assistants: connected, and a request waiting on the wall", async ({ browser }) => {
  test.skip(!want("assistants"));
  test.setTimeout(900_000);
  // A clean slate: only the two connections made here (a re-run would add more).
  psql(`DELETE FROM public.integration_tokens WHERE oauth_client_id IN (SELECT client_id FROM public.oauth_clients WHERE client_name IN ('ChatGPT', 'Claude'));
        DELETE FROM public.oauth_clients WHERE client_name IN ('ChatGPT', 'Claude');`);
  await connect(browser, "ChatGPT", "family:read tasks:write shopping:write meals:write pocket_money:write");
  await connect(browser, "Claude", "family:read calendar:write tasks:write home:read");

  for (const lang of ["en", "de"]) {
    const { ctx, page } = await open(browser, { lang, form: PORTRAIT });
    await gotoRetry(page, "/settings/integrations");
    await unlockSettings(page, "#assistants");
    await waitForReady(page);
    const card = page.locator("#assistants");
    await card.waitFor({ timeout: 30_000 });
    await card.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await page.evaluate(() => window.scrollBy(0, -24));
    await page.waitForTimeout(1000);
    await save(page, landing(`ai-settings-${lang}.png`));
    await ctx.close();
  }

  // A pocket-money booking for a child: waits on every wall for a grown-up
  // with the PIN, with the assistant's note in quotes. Each language gets its
  // own request (one expires after two minutes).
  const child = psql(`SELECT p.id FROM public.people p JOIN public.pocket_money_accounts a ON a.person_id = p.id
                      WHERE p.is_child ORDER BY p.created_at DESC LIMIT 1`);
  const note = { en: "Mowed the lawn on Saturday", de: "Hat am Samstag den Rasen gemäht" };
  for (const lang of ["en", "de"] as const) {
    const { ctx, page } = await open(browser, { lang, form: PORTRAIT });
    await settledHome(page);
    const out = await mcp("ChatGPT", "book_pocket_money", { person_id: child, amount: 5, type: "deposit", note: note[lang] });
    expect(out).toContain("pending_confirmation");
    await page.locator("[data-assistant-action]").first().waitFor({ timeout: 45_000 });
    await page.waitForTimeout(1500);
    await save(page, landing(`ai-approval-on-wall-${lang}.png`));
    // Denied on the wall, as anyone at a screen may: nothing is booked.
    const card = page.locator("[data-assistant-action]").first();
    await card.locator("button", { hasText: /^\s*(Deny|Ablehnen)\s*$/ }).click();
    await expect(page.locator("[data-assistant-action]")).toHaveCount(0, { timeout: 30_000 });
    await ctx.close();
  }
});

/* -------------------------------------------------------------------- rewards */

// The rewards page at 1440×900, the child's view (creature, stage, points and
// the first rewards), in light and dark: rewards-{en,de}-{light,dark}.png.
// A reward's title is stored in one language, so 4b-seed-extras.mjs titles the
// catalogue in each shot's language first (and fails if it cannot), and the
// cards on screen are checked against the catalogue before the shot is saved.
test("the rewards page in each language", async ({ browser }) => {
  test.skip(!want("rewards"));
  const langs = (process.env.REWARDS_LANGS || "en,de").split(",").filter(Boolean) as ("de" | "en")[];
  // The child whose creature grows with points, with the most of them.
  const child = psql(`SELECT c.person_id FROM public.creatures c
                      LEFT JOIN public.todo_point_awards a ON a.person_id = c.person_id
                      WHERE c.enabled AND c.grows_with = 'points'
                      GROUP BY c.person_id ORDER BY coalesce(sum(a.points), 0) DESC LIMIT 1`);
  expect(child, "a child whose creature grows with points").not.toBe("");
  try {
    for (const lang of langs) {
      seedFor(null, lang);
      for (const theme of ["light", "dark"] as const) {
        const { ctx, page } = await open(browser, { lang, theme, form: WALL(1440, 900) });
        await gotoRetry(page, `/rewards?child=${child}`);
        await waitForReady(page);
        const cards = page.getByTestId("reward-card");
        await cards.first().waitFor({ timeout: 30_000 });
        const titles = await cards.locator("p.font-semibold").allInnerTexts();
        expect(titles.length, "reward cards").toBeGreaterThan(1);
        expect(rewardLanguageProblems(titles, lang), `reward titles on the ${lang} page`).toEqual([]);
        await page.waitForTimeout(800);
        await save(page, landing(`rewards-${lang}-${theme}.png`));
        await ctx.close();
      }
    }
  } finally {
    seedFor(null); // back to the default capture language
  }
});

/* ------------------------------------------------------------------ languages */

test("portrait Home in French and Chinese", async ({ browser }) => {
  test.skip(!want("languages"));
  for (const lang of ["fr", "zh"]) {
    const { ctx, page } = await open(browser, { lang, form: PORTRAIT });
    await home(page);
    await save(page, landing(`languages-${lang}.png`));
    await ctx.close();
  }
});

/* -------------------------------------------------------------------- barcode */

test("shopping on a phone with the barcode sheet open", async ({ browser }) => {
  test.skip(!want("barcode"));
  for (const lang of ["en", "de"]) {
    const { ctx, page } = await open(browser, { lang, theme: "light", form: PHONE });
    await gotoRetry(page, "/einkaufen");
    await waitForReady(page);
    await page.getByTestId("einkaufen-scan-barcode").click();
    // No camera on the capture machine: the sheet says so and offers a photo or typing the number.
    await page.getByTestId("barcode-manual").waitFor({ timeout: 20_000 });
    await page.waitForTimeout(1500);
    await save(page, landing(`shopping-barcode-phone-${lang}.png`));
    await ctx.close();
  }
});
