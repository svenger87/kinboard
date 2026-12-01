import { test, type Browser } from "@playwright/test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { IMAGES_DIR, killAnimations, pinClockToSchoolDay, prepare, setTheme, waitForReady, expectAuthed, gotoRetry } from "./helpers";

/**
 * Shots that are not one route in one of the standard forms:
 *
 *   images/shopping-pwa-mobile.PNG   the shopping app (/einkaufen) on a phone, German, light
 *   images/tesla-mobile.PNG          /tesla on a phone, German, dark
 *   landing/ (LANDING_DIR)           a hero set for the landing page: Home on a
 *                                    1080×1920 and a 1920×1080 wall screen, Home
 *                                    and the shopping app on a phone; en and de
 *
 * Run: npm run capture -- --project=extras
 */
test.describe.configure({ mode: "serial", timeout: 240_000 });

const BASE = process.env.BASE_URL || "http://localhost:3201";
const here = path.dirname(fileURLToPath(import.meta.url));
// The landing page's set lives in the landing repo, not here: copy it there.
const LANDING_DIR = process.env.LANDING_DIR || path.resolve(here, "..", "out", "landing");
const PHONE = { viewport: { width: 402, height: 874 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" };
const WALL = (width: number, height: number) => ({ viewport: { width, height }, deviceScaleFactor: 1, hasTouch: true });

async function shoot(browser: Browser, opts: { route: string; out: string; lang: string; theme: "light" | "dark"; form: object; clean?: boolean }) {
  const ctx = await browser.newContext({ ...opts.form, storageState: "./playwright/storageState.json", serviceWorkers: "block", reducedMotion: "reduce",
    locale: opts.lang === "de" ? "de-DE" : "en-US" });
  await ctx.addCookies([
    { name: "NEXT_LOCALE", value: opts.lang, url: BASE },
    // The hero shots leave out the "install the shopping app" prompt.
    ...(opts.clean ? [{ name: "shopping-pwa-prompt-dismissed", value: "true", url: BASE }] : []),
  ]);
  const page = await ctx.newPage();
  await pinClockToSchoolDay(page);
  await setTheme(page, opts.theme);
  await killAnimations(page);
  await prepare(page);
  await gotoRetry(page, opts.route);
  await waitForReady(page);
  // A page that is refetching (the vehicle page's "refreshing" badge, a
  // spinning refresh button) is not aria-busy: wait for the spinners too.
  await page.waitForFunction(() => document.querySelectorAll(".animate-spin").length === 0, null, { timeout: 30_000 }).catch(() => {});
  await expectAuthed(page);
  mkdirSync(path.dirname(opts.out), { recursive: true });
  await page.screenshot({ path: opts.out, type: "png" });
  console.log(`  ${path.relative(process.cwd(), opts.out)}`);
  await ctx.close();
}

test("phone shots in the wiki's images/", async ({ browser }) => {
  test.skip(process.env.ONLY_LANDING === "1");
  await shoot(browser, { route: "/einkaufen", out: path.join(IMAGES_DIR, "shopping-pwa-mobile.PNG"), lang: "de", theme: "light", form: PHONE });
  await shoot(browser, { route: "/tesla", out: path.join(IMAGES_DIR, "tesla-mobile.PNG"), lang: "de", theme: "dark", form: PHONE });
});

for (const lang of ["en", "de"]) {
  test(`landing hero set (${lang})`, async ({ browser }) => {
    const out = (name: string) => path.join(LANDING_DIR, `${name}-${lang}.png`);
    await shoot(browser, { route: "/", out: out("home-wall-portrait-1080x1920"), lang, theme: "dark", form: WALL(1080, 1920), clean: true });
    await shoot(browser, { route: "/", out: out("home-wall-landscape-1920x1080"), lang, theme: "dark", form: WALL(1920, 1080), clean: true });
    await shoot(browser, { route: "/", out: out("home-phone"), lang, theme: "light", form: PHONE, clean: true });
    await shoot(browser, { route: "/einkaufen", out: out("shopping-app-phone"), lang, theme: "light", form: PHONE, clean: true });
  });
}
