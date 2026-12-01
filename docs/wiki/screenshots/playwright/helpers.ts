import { Page, expect } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
// @ts-expect-error plain ESM module shared with the node scripts
import { captureMoment } from "../scripts/capture-date.mjs";

// ESM doesn't expose __dirname; reconstruct from import.meta.url.
// Playwright transpiles via tsx which honors import.meta.
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** The demo database container (demo.env's PROJECT_NAME + "-db"). */
export const DB_CONTAINER = process.env.KINBOARD_DB_CONTAINER || "kinboard-demo-db";

/** Resolved at module-load — read the demo family's join code from postgres. */
export function getDemoJoinCode(): string {
  const out = execSync(
    `docker exec ${DB_CONTAINER} psql -U postgres -d postgres -tAc "SELECT join_code FROM public.families LIMIT 1"`,
    { encoding: "utf8" },
  ).trim();
  if (!out) throw new Error("Could not read demo join code from postgres");
  return out;
}

/** Where screenshots land. Resolved relative to playwright/ -> screenshots/ -> docs/wiki/images/. */
export const IMAGES_DIR = path.resolve(
  __dirname,
  "..",
  "..",
  "images",
);

export const MOBILE_IMAGES_DIR = path.resolve(IMAGES_DIR, "mobile");

/**
 * Disable animations + smooth scrolling globally so screenshots are
 * deterministic. Inject before each navigation.
 */
export async function killAnimations(page: Page) {
  await page.addInitScript(() => {
    const style = document.createElement("style");
    style.id = "__screenshot-anti-animation";
    style.textContent = `
      *, *::before, *::after {
        animation-duration: 0s !important;
        animation-delay: 0s !important;
        transition-duration: 0s !important;
        transition-delay: 0s !important;
        scroll-behavior: auto !important;
      }
    `;
    document.documentElement.appendChild(style);
  });
}

/**
 * Force a specific theme via next-themes' localStorage convention. Reads
 * SCREENSHOT_THEME from process.env (set per project in playwright.config.ts).
 * Defaults to "dark" if unset.
 */
export const SCREENSHOT_THEME =
  (process.env.SCREENSHOT_THEME ?? "dark") as "light" | "dark";

/**
 * Pin the page's clock to the capture moment (scripts/capture-date.mjs): a
 * Monday at 10:30 in mid-September, so the dashboard shows a school day, a
 * "Good morning" and nothing seasonal. The seed uses the same day as today.
 */
export async function pinClockToSchoolDay(page: Page) {
  await page.clock.install({ time: captureMoment() });
  await page.clock.resume();
}

export async function setTheme(page: Page, theme: "light" | "dark" = SCREENSHOT_THEME) {
  await page.addInitScript((t) => {
    try { window.localStorage.setItem("theme", t); } catch { /* ignore */ }
  }, theme);
}

/**
 * Suffix the filename with the theme so light + dark variants don't
 * overwrite each other. Only applied when SCREENSHOT_THEME is "light";
 * dark stays at the un-suffixed canonical name (matches the wiki's
 * default-dark expectation).
 */
export function themedName(name: string): string {
  if (SCREENSHOT_THEME === "light") {
    return name.replace(/\.png$/, "") + "-light";
  }
  return name;
}

/**
 * Wait for the page to be visually settled — DOM ready + network idle +
 * any in-flight image loads. Catches most "page rendered halfway" cases.
 */
export async function waitForReady(page: Page, minText = 60) {
  await page.waitForLoadState("domcontentloaded");
  // A live-update stream keeps the network busy: never wait for idle unbounded.
  await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
  // The auth guard's shell and the widgets' loading cards say aria-busy, the
  // pages' skeletons shimmer; wait for both to go (a first visit also
  // compiles the route). On a loaded machine a request can time out and the
  // guard shows "can't reach the server": reload and try again, three times.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const settled = await page
      .waitForFunction((minText) => {
        // Before hydration the page is a bare shell with no busy markers at
        // all: require the page's own content to be there too.
        // More than a page header, and actually visible: settings pages show
        // their title long before their cards, and cards can sit in the DOM
        // at opacity 0 until their entrance runs. Count only text the viewer
        // would see (opacity and visibility up the tree, inside the viewport).
        const main = document.querySelector("main");
        let visible = 0;
        if (main) {
          const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n && visible <= minText; n = walker.nextNode()) {
            const el = n.parentElement;
            const t = n.textContent?.trim() ?? "";
            if (!el || !t) continue;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.bottom < 0 || r.top > innerHeight) continue;
            if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
            visible += t.length;
          }
        }
        const rendered = visible > minText;
        return rendered && document.querySelectorAll('[aria-busy="true"], .skeleton-shimmer').length === 0;
      }, minText, { timeout: 45_000 })
      .then(() => true, () => false);
    const unreachable = await page.getByRole("button", { name: /try again|erneut versuchen/i }).first()
      .isVisible().catch(() => false)
      && await page.getByText(/can't reach|nicht erreichbar/i).first().isVisible().catch(() => false);
    if (settled && !unreachable) break;
    console.log(`  (attempt ${attempt}: ${unreachable ? "server unreachable" : "still loading"} — ${attempt < 3 ? "reloading" : "capturing anyway"})`);
    if (attempt < 3) {
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
    }
  }
  // Then wait for the page to stop changing: lists fetched after hydration
  // and layout animations (cards sliding into place) settle. Stable means the
  // same text and element positions three readings in a row, 500 ms apart.
  let last = "";
  let same = 0;
  const until = Date.now() + 25_000;
  while (Date.now() < until && same < 3) {
    await page.waitForTimeout(500);
    const sig = await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll("body *")).slice(0, 400);
      let sum = 0;
      for (const el of els) { const r = el.getBoundingClientRect(); sum += Math.round(r.top) * 3 + Math.round(r.left) + Math.round(r.height); }
      return `${document.body.innerText.length}:${els.length}:${sum}`;
    }).catch(() => "");
    same = sig === last ? same + 1 : 0;
    last = sig;
  }
  // Lazy images (thumbnails) only load once scrolled to; force them.
  await page.evaluate(() => document.querySelectorAll('img[loading="lazy"]').forEach((i) => ((i as HTMLImageElement).loading = "eager"))).catch(() => {});
  await page
    .evaluate(() => Promise.race([
      new Promise((res) => setTimeout(res, 15_000)),
      Promise.all(
        Array.from(document.images)
          .filter((img) => !img.complete)
          .map(
            (img) =>
              new Promise((res) => {
                img.addEventListener("load", res, { once: true });
                img.addEventListener("error", res, { once: true });
              }),
          ),
      ),
    ]))
    .catch(() => {});
  await page.waitForTimeout(500);
}

/**
 * Take a screenshot of the current page (full viewport, not full page).
 * Path is resolved under docs/wiki/images/ for kiosk shots and
 * docs/wiki/images/mobile/ for mobile shots.
 */
export async function snap(
  page: Page,
  name: string,
  opts: { fullPage?: boolean; mobile?: boolean } = {},
) {
  const dir = opts.mobile ? MOBILE_IMAGES_DIR : IMAGES_DIR;
  const themed = themedName(name);
  const filename = themed.endsWith(".png") ? themed : `${themed}.png`;
  const out = path.join(dir, filename);
  await page.screenshot({
    path: out,
    fullPage: opts.fullPage ?? false,
    omitBackground: false,
  });
  console.log(`  ${path.relative(process.cwd(), out)}`);
}

/**
 * Verify a route returned 200, not the auth-guard redirect. If you see
 * the join page, the storageState bootstrap didn't take.
 */
export async function expectAuthed(page: Page) {
  const url = page.url();
  if (url.includes("/join")) {
    throw new Error(
      `Route redirected to /join — storageState.json missing or stale. Re-run 00-bootstrap.spec.ts.`,
    );
  }
}

/**
 * What every capture page needs besides theme and clock: no dev-server
 * indicator, settings unlocked, and a believable news feed (the real one
 * would put today's press photos into the wiki).
 */
export async function prepare(page: Page) {
  await page.addInitScript(() => {
    try { sessionStorage.setItem("tiedenwerk_settings_unlock", "unlocked"); } catch { /* ignore */ }
    const hide = () => {
      const el = document.createElement("style");
      el.textContent = "nextjs-portal{display:none!important}";
      document.head.appendChild(el);
    };
    if (document.head) hide();
    else document.addEventListener("DOMContentLoaded", hide);
  });
  // Relative to the pinned clock, not the real one ("40 min ago", not "in 2 months").
  const now = captureMoment().getTime();
  const news = [
    ["New cycle lanes downtown due to be finished by spring", "Local"],
    ["City library extends its Saturday opening hours", "Culture"],
    ["Bakery on the market square turns fifty", "Local"],
    ["Forecasters expect a mild weekend", "Weather"],
    ["Park swimming pool reopens after renovation", "Local"],
    ["Farmers' market moves to the town hall square", "Local"],
    ["Youth orchestra plays a free concert on Sunday", "Culture"],
  ].map(([title, category], i) => ({
    title, link: `https://example.org/news/${i}`, pubDate: new Date(now - (i + 1) * 40 * 60e3).toUTCString(),
    description: title, category, source: "demo", sourceName: "City Herald",
  }));
  await page.route(/\/api\/news(\?|$)/, (r) => r.fulfill({ json: { news } }));
}

/**
 * page.goto, retried: `next dev` restarts itself when it nears its memory
 * threshold, and a navigation that lands in the restart fails outright.
 */
export async function gotoRetry(page: Page, path: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      await page.goto(path, { waitUntil: "domcontentloaded", timeout: 60_000 });
      return;
    } catch (e) {
      if (attempt >= 4) throw e;
      console.log(`  (goto ${path} failed, attempt ${attempt}: ${String(e).split("\n")[0]} — retrying)`);
      await page.waitForTimeout(5000);
    }
  }
}
