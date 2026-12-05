import { test, expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createThrowawayFamily, deleteThrowawayFamily, gotoAfterJoin } from "./throwaway-family";
import { dbContainer } from "./whole-database";
import { zonedWallTimeToUtc } from "../src/lib/integration-event-input";

/**
 * The board shows the family's time on every device (#700), against a
 * running stack: a family in Europe/Berlin, looked at from a browser in
 * Berlin, in Los Angeles and in Auckland, must show every event on the same
 * day at the same clock time -- the events at 23:30 and 00:15 Berlin time
 * that change day elsewhere, and one on the morning Berlin moves to summer
 * time -- and the same day as today, on the calendar page and on Home. A
 * time typed into the event dialog in Los Angeles is Berlin time.
 *
 * Needs FAMILY_CODE (a running stack) and a server that lets a new family in
 * (TIEDENWERK_ALLOW_NEW_FAMILIES=true, see throwaway-family.ts).
 */

const FAMILY_CODE = process.env.FAMILY_CODE ?? "";
const ZONE = "Europe/Berlin";
const VIEWERS = ["Europe/Berlin", "America/Los_Angeles", "Pacific/Auckland"] as const;
/**
 * 00:30 on Friday 4 December in Berlin; still Thursday the 3rd in Los Angeles.
 * In the past on purpose: a clock ahead of the server makes every session
 * token look expired.
 */
const NOW = new Date("2026-12-03T23:30:00Z");

const EVENTS = [
  // title, start, end (UTC), the Berlin day and clock it must show everywhere
  { title: "Probe late", start: "2026-12-03T22:30:00Z", end: "2026-12-03T22:50:00Z", day: "Thursday, December 3rd, 2026", from: "23:30", to: "23:50" },
  { title: "Probe early", start: "2026-12-03T23:15:00Z", end: "2026-12-03T23:45:00Z", day: "Friday, December 4th, 2026", from: "00:15", to: "00:45" },
  { title: "Probe noon", start: "2026-12-04T11:00:00Z", end: "2026-12-04T12:00:00Z", day: "Friday, December 4th, 2026", from: "12:00", to: "13:00" },
  // 29 March: Berlin's clocks go from 02:00 to 03:00.
  { title: "Probe spring", start: "2026-03-29T01:30:00Z", end: "2026-03-29T02:30:00Z", day: "Sunday, March 29th, 2026", from: "03:30", to: "04:30" },
];

function psql(sql: string): string {
  return execFileSync("docker", ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-c", sql], { encoding: "utf8" }).trim();
}

/** A context in `timezoneId` signed in as the family, its clock at NOW. */
async function viewer(browser: Browser, owner: BrowserContext, timezoneId: string, baseURL: string | undefined, fixedClock = true): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ timezoneId, locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 }, baseURL });
  await context.addCookies(await owner.cookies());
  const page = await context.newPage();
  if (fixedClock) await page.clock.setFixedTime(NOW);
  return { context, page };
}

/**
 * Open the calendar at `url` in `view`. A cold dev server sometimes leaves a
 * page on its loading screen; one that has not drawn the view switch in 45 s
 * is loaded again, twice at most.
 */
async function openCalendar(page: Page, url: string, view: "Week" | "Month"): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    try {
      await page.getByRole("radio", { name: view }).click({ timeout: 45_000 });
      return;
    } catch (error) {
      if (attempt >= 2) throw error;
    }
  }
}

/** The day header (PPPP) of the week column an element is drawn in. */
async function weekColumnOf(page: Page, element: ReturnType<Page["locator"]>): Promise<string> {
  const box = await element.boundingBox();
  if (!box) return "not drawn";
  const x = box.x + box.width / 2;
  for (const header of await page.locator('button[aria-label*=", 2026"]').all()) {
    const h = await header.boundingBox();
    const label = (await header.getAttribute("aria-label")) ?? "";
    if (h && x >= h.x && x <= h.x + h.width && /day, \w+ \d+\w\w, 2026/.test(label)) return label.split(" · ")[0];
  }
  return "no column";
}

test.describe("the family's time on every device", () => {
  test.skip(!FAMILY_CODE, "needs a running stack");
  test.use({ serviceWorkers: "block" });
  // One family for the four tests (made again if a failure restarts the
  // worker); each can be run alone with -g.
  test.describe.configure({ timeout: 600_000 });

  let owner: BrowserContext;
  let ownerPage: Page;
  let familyId = "";
  let familyName = "";
  let calendarId = "";

  test.beforeAll(async ({ browser, baseURL }) => {
    test.setTimeout(300_000);
    owner = await browser.newContext({ locale: "en-US", serviceWorkers: "block", baseURL });
    await owner.addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL ?? "http://localhost:3000" }]);
    ownerPage = await owner.newPage();
    familyName = `probe-family-time-${Date.now()}`;
    await ownerPage.goto("/join", { waitUntil: "domcontentloaded" });
    familyId = await createThrowawayFamily(ownerPage, familyName);
    psql(`INSERT INTO settings (family_id, key, value) VALUES ('${familyId}', 'timezone', '"${ZONE}"'::jsonb)
          ON CONFLICT (family_id, key) DO UPDATE SET value = EXCLUDED.value`);
    calendarId = psql(`INSERT INTO calendars (family_id, name, color) VALUES ('${familyId}', 'Probe calendar', '#3b82f6') RETURNING id`).split("\n")[0];
    for (const e of EVENTS) {
      psql(`INSERT INTO events (calendar_id, title, start_at, end_at, all_day) VALUES ('${calendarId}', '${e.title}', '${e.start}', '${e.end}', false)`);
    }
    // For Home and the screensaver, looked at on the real clock: 23:30 today
    // and 00:15 tomorrow, Berlin time -- two days in Berlin, one afternoon
    // in Los Angeles, the next late morning in Auckland.
    const todayKey = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE }).format(Date.now());
    const todayNumber = Date.parse(`${todayKey}T00:00:00Z`) / 86_400_000;
    for (const [title, day, minutes] of [["Probe tonight", todayNumber, 23 * 60 + 30], ["Probe after midnight", todayNumber + 1, 15]] as const) {
      const start = zonedWallTimeToUtc(day, minutes * 60_000, ZONE);
      psql(`INSERT INTO events (calendar_id, title, start_at, end_at, all_day) VALUES ('${calendarId}', '${title}', '${start.toISOString()}', '${new Date(start.getTime() + 20 * 60_000).toISOString()}', false)`);
    }
    await gotoAfterJoin(ownerPage, "/calendar");
  });

  test.afterAll(async () => {
    if (familyId) await deleteThrowawayFamily(ownerPage, familyId, familyName);
    await owner?.close();
  });

  test("week and month views and the day panel show Berlin time in Berlin, Los Angeles and Auckland", async ({ browser, baseURL }) => {
    const seen: Record<string, string[]> = {};
    for (const zone of VIEWERS) {
      const { context, page: p } = await viewer(browser, owner, zone, baseURL);
      const lines: string[] = [];
      try {
        // Week view of 3-4 December, and the week of 29 March.
        for (const date of ["2026-12-03", "2026-03-29"]) {
          await openCalendar(p, `/calendar?date=${date}`, "Week");
          for (const e of EVENTS.filter((ev) => ev.start.slice(0, 7) === date.slice(0, 7))) {
            const block = p.locator(`[aria-label^="${e.title}, "]`).first();
            await expect(block).toBeVisible({ timeout: 90_000 });
            // The grid can still be settling (scrolling to the hours, the headers'
            // layout): ask until the block sits under a day's header.
            let column = "";
            await expect.poll(async () => (column = await weekColumnOf(p, block)), { timeout: 20_000 }).not.toMatch(/^(no column|not drawn)$/);
            lines.push(`week ${e.title}: ${await block.getAttribute("aria-label")} in ${column}`);
          }
        }
        // Month view of December: each event in its own day's cell, and today is the 4th.
        await openCalendar(p, "/calendar?date=2026-12-03", "Month");
        for (const e of EVENTS.slice(0, 3)) {
          const cell = p.locator(`button[aria-label^="${e.day}"]`).locator("xpath=..");
          await expect(cell.getByText(e.title).first()).toBeVisible({ timeout: 30_000 });
          lines.push(`month ${e.title}: in ${e.day}`);
        }
        for (const day of ["Thursday, December 3rd, 2026", "Friday, December 4th, 2026"]) {
          const cls = (await p.locator(`button[aria-label^="${day}"]`).locator("xpath=..").getAttribute("class")) ?? "";
          lines.push(`month today ${day}: ${cls.includes("ring-primary bg-primary") ? "yes" : "no"}`);
        }
        // The day panel of the 4th lists the 00:15 and the noon event, not 23:30.
        await openCalendar(p, "/calendar?date=2026-12-04", "Month");
        await expect(p.getByText("Probe noon").first()).toBeVisible({ timeout: 30_000 });
        const panel = p.locator("h2", { hasText: "Friday, December 4" }).locator("xpath=ancestor::div[contains(@class, 'h-full')][1]");
        await expect(panel.getByText("Probe noon").first()).toBeVisible({ timeout: 30_000 });
        for (const t of ["Probe late", "Probe early", "Probe noon"]) {
          lines.push(`panel 4th ${t}: ${(await panel.getByText(t, { exact: true }).count()) > 0 ? "listed" : "absent"}`);
        }
        // Whose time it is, on a device whose own clock differs.
        lines.push(`hint: ${(await p.getByText("Family time: Europe/Berlin").count()) > 0 ? "shown" : "none"}`);
      } finally {
        await context.close();
      }
      seen[zone] = lines;
    }

    // Berlin is right...
    const berlin = seen["Europe/Berlin"];
    for (const e of EVENTS) expect(berlin).toContain(`week ${e.title}: ${e.title}, ${e.from} - ${e.to} in ${e.day}`);
    expect(berlin).toContain("month today Friday, December 4th, 2026: yes");
    expect(berlin).toContain("month today Thursday, December 3rd, 2026: no");
    expect(berlin).toContain("panel 4th Probe late: absent");
    expect(berlin).toContain("panel 4th Probe early: listed");
    expect(berlin).toContain("hint: none");
    // ... and every other zone shows the same, bar the hint.
    for (const zone of VIEWERS.slice(1)) {
      expect(seen[zone].filter((l) => !l.startsWith("hint:")), zone).toEqual(berlin.filter((l) => !l.startsWith("hint:")));
      expect(seen[zone], zone).toContain("hint: shown");
    }
  });

  test("Home and the screensaver show Berlin's clock, days and times in every zone", async ({ browser, baseURL }) => {
    // On the real clock: Home's device session does not survive a clock set
    // back before it was made. The two events of beforeAll are 23:30 today and
    // 00:15 tomorrow in Berlin; a device's own clock would put both on one
    // afternoon in Los Angeles (14:30, 15:15) and one late morning in Auckland.
    const berlinClock = (at: number) => new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
    for (const zone of VIEWERS) {
      const { context, page: p } = await viewer(browser, owner, zone, baseURL, false);
      try {
        await p.goto("/", { waitUntil: "domcontentloaded" });
        await expect(p.getByText("Probe after midnight").first()).toBeVisible({ timeout: 90_000 });
        const body = (await p.locator("body").innerText()).replace(/\s+/g, " ");
        expect(body, `${zone} Home events`).toMatch(/Today 23:30 Probe tonight Tomorrow 00:15 Probe after midnight/i);
        // The clock's date line: Berlin's day (in Auckland it is often already the next one).
        const berlinDate = new Intl.DateTimeFormat("en-US", { timeZone: ZONE, weekday: "long", month: "long", day: "numeric" }).format(Date.now());
        expect(body.toLowerCase(), `${zone} Home date`).toContain(berlinDate.toLowerCase());
        const before = Date.now();
        const shown = (await p.locator("time.clock-glow").first().innerText()).replace(/\s+/g, "");
        expect([berlinClock(before), berlinClock(Date.now())], `${zone} Home clock`).toContain(shown);

        await p.goto("/settings/screensaver", { waitUntil: "domcontentloaded" });
        await p.locator("#screensaver-preview").click({ timeout: 90_000 });
        await expect(p.getByText("Probe after midnight").first()).toBeVisible({ timeout: 60_000 });
        const saverText = (await p.locator("body").innerText()).replace(/\s+/g, " ");
        expect(saverText, `${zone} screensaver events`).toMatch(/Probe tonight Today, 23:30 Probe after midnight Tomorrow, 00:15/i);
        expect(saverText.toLowerCase(), `${zone} screensaver date`).toContain(new Intl.DateTimeFormat("en-US", { timeZone: ZONE, weekday: "long", month: "long", day: "numeric" }).format(Date.now()).toLowerCase());
      } finally {
        await context.close();
      }
    }
  });

  test("portrait and landscape screens from Los Angeles, to look at", async ({ browser, baseURL }, testInfo) => {
    // Portrait and landscape household screens, seen from Los Angeles, to
    // look at. On the real clock: a fixed one stops the page's transitions
    // half-way, and the week of 3-4 December is asked for by date anyway.
    const { context, page: shot } = await viewer(browser, owner, "America/Los_Angeles", baseURL, false);
    try {
      for (const [name, width, height] of [["portrait", 1080, 1920], ["landscape", 1920, 1080]] as const) {
        await shot.setViewportSize({ width, height });
        await openCalendar(shot, "/calendar?date=2026-12-03", "Week");
        await expect(shot.locator('[aria-label^="Probe early, "]').first()).toBeVisible({ timeout: 120_000 });
        await shot.waitForTimeout(1500);
        await shot.screenshot({ path: testInfo.outputPath(`calendar-la-${name}.png`) });
        await shot.goto("/", { waitUntil: "domcontentloaded" });
        await expect(shot.getByText("Probe after midnight").first()).toBeVisible({ timeout: 120_000 });
        await shot.waitForTimeout(1500);
        await shot.screenshot({ path: testInfo.outputPath(`home-la-${name}.png`) });
      }
    } finally {
      await context.close();
    }
  });

  test("a time typed in Los Angeles is Berlin time", async ({ browser, baseURL }) => {
    // A time typed in Los Angeles is Berlin time: 23:30 on the family's today, the 4th.
    const { context, page: la } = await viewer(browser, owner, "America/Los_Angeles", baseURL);
    try {
      await openCalendar(la, "/calendar", "Week");
      await la.getByRole("button", { name: "Event", exact: true }).click({ timeout: 60_000 });
      await la.locator("#title").fill("Probe typed");
      await la.locator('input[type="time"]').first().fill("23:30");
      await la.locator('input[type="time"]').nth(1).fill("23:45");
      await la.getByRole("button", { name: "Create event" }).click({ timeout: 30_000 });
      await expect(la.getByRole("dialog")).toHaveCount(0, { timeout: 15_000 });
    } finally {
      await context.close();
    }
    expect(psql(`SELECT to_char(start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI') FROM events WHERE calendar_id = '${calendarId}' AND title = 'Probe typed'`))
      .toBe("2026-12-04T22:30");
  });
});
