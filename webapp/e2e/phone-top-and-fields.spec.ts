import { test, expect, type Page } from "@playwright/test";
import { establishSession } from "./session";

/**
 * Every page on a phone: nothing wider than the screen, the first content a
 * small gap below the top safe area, and every text field at least 16 px.
 *
 * The 16 px floor is iOS's: Safari zooms the page in when a field whose text
 * is smaller than 16 px gets focus, and leaves it zoomed after the keyboard
 * closes. The shared Input and Textarea were 14 px, and dialogs that focus
 * their first field on opening triggered it without a tap. The viewport keeps
 * pinch-zoom on purpose (WCAG), so the fix is the field size, not
 * `maximum-scale`. globals.css raises text fields to 16 px on touch-sized
 * screens; this checks the result in the browser, so a field with its own
 * smaller size cannot slip under it.
 *
 * The top: pages used to start at 0, 16, 30 or 64 px depending on their own
 * wrapper, and only some of them added the safe area. PageShell now adds the
 * inset for every page (`--safe-top`, which defaults to
 * env(safe-area-inset-top)), and pages keep a uniform 1rem of their own.
 * Headless browsers report a zero inset, so the test sets `--safe-top` to
 * 59 px — an iPhone's Dynamic Island, installed to the home screen — and
 * checks that nothing starts underneath it.
 *
 * It sets phone sizes itself, so any project runs it at phone size; CI runs
 * it under Chromium and WebKit, which is the engine that matters here.
 */

const familyCode = process.env.FAMILY_CODE;
test.skip(!familyCode, "needs FAMILY_CODE and a running stack");

const INSET = 59;
// The page's own gap above its first content: 1rem of padding, plus the
// sticky settings header's 8 px, an icon's inner padding, or a card's (Home).
// The old phone pt-16 put it at 64-78px, above this.
const MIN_GAP = 8;
const MAX_GAP = 56;

const ROUTES = [
  "/", "/birthdays", "/calendar", "/cameras", "/einkaufen", "/energy", "/games",
  "/games/jigsaw", "/games/minesweeper", "/games/solitaire", "/games/sudoku",
  "/games/trivia", "/games/words", "/home-automation", "/meals", "/media", "/news",
  "/notes", "/photos", "/pocket-money", "/recipes", "/recipes/new", "/recipes/search",
  "/rewards", "/schedule", "/settings", "/settings/bring", "/settings/caldav",
  "/settings/calendar", "/settings/cameras", "/settings/catalogue",
  "/settings/creatures", "/settings/devices", "/settings/energy",
  "/settings/festival-gallery", "/settings/games", "/settings/google",
  "/settings/hints", "/settings/holidays", "/settings/homeassistant",
  "/settings/homeassistant/dashboards", "/settings/homeassistant/energy",
  "/settings/homeassistant/rooms", "/settings/ics", "/settings/integrations",
  "/settings/language", "/settings/layouts", "/settings/local-calendars",
  "/settings/media-players", "/settings/navigation", "/settings/news",
  "/settings/note", "/settings/notes", "/settings/notifications", "/settings/people",
  "/settings/photos", "/settings/plugins", "/settings/pocket-money",
  "/settings/recycle-bin", "/settings/schedule", "/settings/screensaver",
  "/settings/stonks", "/settings/task-log", "/settings/tesla", "/settings/theme",
  "/settings/vehicles", "/settings/vehicles/new", "/settings/videos",
  "/settings/weather", "/settings/widgets", "/shopping", "/stonks", "/todos",
  "/vehicles", "/videos",
];

// PHONE_WIDTHS=390 narrows a local run; CI runs both.
const PHONES = [
  { width: 390, height: 844 },
  { width: 320, height: 568 },
].filter((p) => !process.env.PHONE_WIDTHS || process.env.PHONE_WIDTHS.split(",").includes(String(p.width)));

interface Measure {
  wide: string;
  scrollWidth: number;
  innerWidth: number;
  firstTop: number | null;
  firstWhat: string;
  smallFields: string[];
}

// Plain JS in a string: transpilers that wrap functions in helpers break
// functions handed to page.evaluate.
const MEASURE = `(() => {
  const root = document.querySelector("main") ?? document.body;
  let best = null;
  for (const el of root.querySelectorAll("h1,h2,button,a,img,svg,p,span,input,textarea,canvas")) {
    const b = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    if (b.width < 4 || b.height < 4 || s.visibility === "hidden" || s.opacity === "0") continue;
    if (el.closest(".sr-only,[aria-hidden=true]") || s.position === "fixed" || b.bottom < 0) continue;
    if (!best || b.top < best.top) best = { top: b.top, what: el.tagName.toLowerCase() + " " + (el.textContent || "").trim().slice(0, 30) };
  }
  // A page still loading shows a centred spinner and no heading; its top
  // means nothing yet, so the top is only judged once a heading is visible.
  const heading = [...root.querySelectorAll("h1,h2")].some((h) => {
    const b = h.getBoundingClientRect();
    return b.width > 4 && b.height > 4 && !h.closest(".sr-only");
  });
  // Home has no visible heading; its widget column stands in for one.
  if (!heading && !root.querySelector(".home-column")) best = null;
  // What sticks out, so a red run names the element.
  let wide = "";
  for (const el of document.body.querySelectorAll("*")) {
    const r = el.getBoundingClientRect();
    if (r.width && r.right > innerWidth + 1) { wide = el.tagName.toLowerCase() + "." + String(el.getAttribute("class") || "").split(" ").slice(0, 4).join(".") + " right=" + Math.round(r.right); break; }
  }
  return {
    wide,
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    firstTop: best ? Math.round(best.top) : null,
    firstWhat: best ? best.what : "",
    smallFields: ${SMALL_FIELDS_SRC()},
  };
})()`;

function SMALL_FIELDS_SRC(): string {
  return `(() => {
    const TEXT = /^(text|search|email|url|tel|password|number|date|time|datetime-local|month|week|)$/;
    const out = [];
    for (const el of document.querySelectorAll("input,textarea,select,[contenteditable]")) {
      if (el.tagName === "INPUT" && !TEXT.test((el.getAttribute("type") || "").toLowerCase())) continue;
      if (el.getAttribute("contenteditable") === "false") continue;
      const b = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      if (b.width < 2 || b.height < 2 || s.visibility === "hidden" || s.display === "none") continue;
      const size = parseFloat(s.fontSize);
      if (size < 16) out.push(el.tagName.toLowerCase() + "[" + (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.id || el.getAttribute("type") || "") + "] " + size + "px");
    }
    return out;
  })()`;
}

async function open(page: Page, route: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      await page.goto(route, { waitUntil: "domcontentloaded", timeout: 45_000 });
      break;
    } catch (error) {
      if (attempt >= 2) throw error;
      await page.waitForTimeout(2_000);
    }
  }
  // Home renders an empty, aria-busy <main> while it decides where to start.
  await page.waitForSelector("main:not([aria-busy=true])", { timeout: 30_000 }).catch(() => {});
  // Entry animations (PageHeader slides in from -20 px) and the client-side
  // re-navigation that follows each load.
  await page.waitForTimeout(2_000);
}

async function setInset(page: Page, px: number) {
  await page.evaluate((v) => document.documentElement.style.setProperty("--safe-top", `${v}px`), px);
  await page.waitForTimeout(150);
}

async function measure(page: Page): Promise<Measure> {
  return (await page.evaluate(MEASURE)) as Measure;
}

test.describe("phone pages", () => {
  for (const route of ROUTES) {
    test(`${route} fits a phone, clears the top inset, and has 16 px fields`, async ({ page }, info) => {
      test.setTimeout(120_000);
      await establishSession(page, familyCode!, `claude-phone-top-${info.project.name}`);
      for (const size of PHONES) {
        await page.setViewportSize(size);
        await open(page, route);
        const label = `${route} at ${size.width}px`;

        // Polled: on a slow server the header is still sliding in (from
        // -20px) and late content can widen the page for a moment.
        await expect(async () => {
          const flat = await measure(page);
          expect(flat.scrollWidth, `${label} is wider than the screen (${flat.wide})`).toBeLessThanOrEqual(flat.innerWidth + 1);
          expect(flat.smallFields, `${label}: text fields under 16 px make iOS zoom on focus`).toEqual([]);
          if (flat.firstTop === null) return;
          expect(flat.firstTop, `${label}: first content (${flat.firstWhat}) touches the top edge`).toBeGreaterThanOrEqual(MIN_GAP);
          expect(flat.firstTop, `${label}: first content (${flat.firstWhat}) starts too far down`).toBeLessThanOrEqual(MAX_GAP);
        }).toPass({ timeout: 15_000 });

        await setInset(page, INSET);
        await expect(async () => {
          const notched = await measure(page);
          if (notched.firstTop === null) return;
          expect(notched.firstTop, `${label}: first content (${notched.firstWhat}) is under a ${INSET} px status bar`).toBeGreaterThanOrEqual(INSET + MIN_GAP);
          expect(notched.firstTop, `${label}: the inset is added more than once`).toBeLessThanOrEqual(INSET + MAX_GAP);
        }).toPass({ timeout: 15_000 });
        await setInset(page, 0);
      }
    });
  }
});

/**
 * Dialogs that focus their first field as they open are what made the zoom
 * look like it followed any tap. A representative set, at phone width.
 */
test.describe("phone dialogs", () => {
  const DIALOGS: Array<{ route: string; button: RegExp }> = [
    { route: "/todos", button: /Neue Aufgabe|New task/i },
    { route: "/calendar", button: /^(Termin|Event)$/i },
    { route: "/birthdays", button: /Neuer Geburtstag|New birthday/i },
  ];

  for (const { route, button } of DIALOGS) {
    test(`the dialog on ${route} opens with 16 px fields`, async ({ page }, info) => {
      test.setTimeout(90_000);
      await establishSession(page, familyCode!, `claude-phone-top-${info.project.name}`);
      await page.setViewportSize(PHONES[0]);
      await open(page, route);
      // dispatchEvent, not click: on a phone the FAB sits in the corner where
      // toasts appear, and a toast from the stack (a sync error, say) takes
      // the pointer. The dialog and its fields are what is under test.
      await page.getByRole("button", { name: button }).first().dispatchEvent("click");
      const dialog = page.getByRole("dialog").first();
      await expect(dialog).toBeVisible();
      await page.waitForTimeout(400);
      const fields = await dialog.evaluate(() => document.querySelectorAll("[role=dialog] input, [role=dialog] textarea").length);
      expect(fields, "the dialog has no text fields to check").toBeGreaterThan(0);
      const { smallFields } = await measure(page);
      expect(smallFields, `${route} dialog: text fields under 16 px make iOS zoom on focus`).toEqual([]);
    });
  }
});
