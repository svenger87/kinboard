import { test, expect, type Page } from "@playwright/test";
import { establishSession } from "./session";

/**
 * A browser without a usable service worker must not log an error on every
 * page. That is more common than it sounds: plain http on a LAN address, a
 * self-signed certificate, a privacy mode, or Playwright's own
 * `serviceWorkers: "block"`. Under the last one `register()` resolves to
 * `undefined` instead of a registration, and `useServiceWorker` read
 * `reg.waiting` off it:
 *
 *   [PWA] Service worker registration failed: TypeError: undefined is not
 *   an object (evaluating 'reg.waiting')
 *
 * on every page load. A rejected `register()` (the certificate and LAN-http
 * cases) logged the same `[PWA] … failed` error, also once per page.
 *
 * Four shapes are covered: Playwright's block, `register()` resolving to
 * nothing (what the block does, without depending on when its stub lands),
 * `register()` rejecting with a SecurityError, and the API missing
 * altogether. /join renders the provider without a session, so every case
 * runs without a family code; with FAMILY_CODE set, signed-in pages are
 * visited too.
 */
const FAMILY_CODE = process.env.FAMILY_CODE ?? "";

// Needs a running Tiedenwerk. CI's stack-free job has none, and its browser
// projects skip anything without FAMILY_CODE; the boot-stack jobs set it and
// run this file in desktop and webkit (e2e.yml).
test.skip(!FAMILY_CODE, "needs a running Tiedenwerk (set FAMILY_CODE)");
const DEVICE = "pwa-no-sw";
const SIGNED_IN_PAGES = ["/", "/todos", "/calendar"];

/** `[PWA]` or `waiting` in an error, wherever it surfaces. */
const PWA_ERROR = /\[PWA\]|waiting/i;

function collectPwaErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && PWA_ERROR.test(msg.text())) errors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    if (PWA_ERROR.test(String(err))) errors.push(String(err));
  });
  return errors;
}

/** Counts `register()` calls, so a case cannot pass by never registering. */
async function countRegisterCalls(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __swRegisterCalls: number };
    w.__swRegisterCalls = 0;
    const sw = navigator.serviceWorker;
    if (!sw) return;
    const original = sw.register;
    sw.register = function (this: ServiceWorkerContainer, ...args: Parameters<ServiceWorkerContainer["register"]>) {
      w.__swRegisterCalls++;
      return original.apply(this, args);
    };
  });
}

async function visit(page: Page, path: string) {
  // The app re-navigates to the same URL shortly after a load (and WebKit
  // does it late enough to collide with a goto). The page still loads, and
  // registers, either way, so an aborted navigation is not a failure.
  await page.goto(path, { waitUntil: "commit" }).catch((err: unknown) => {
    if (!/interrupted|ERR_ABORTED/.test(String(err))) throw err;
  });
  // The registration runs in an effect after hydration: wait until the page
  // has called register() (or, without the API, has rendered), then give the
  // promise time to resolve, or throw, before the next page.
  await page
    .waitForFunction(
      () => {
        const calls = (window as unknown as { __swRegisterCalls?: number }).__swRegisterCalls;
        return calls === undefined ? document.readyState === "complete" : calls > 0;
      },
      undefined,
      { timeout: 20_000 },
    )
    .catch(() => {
      // A navigation of the app's own can destroy the context mid-wait; the
      // fixed wait below still covers the registration.
    });
  await page.waitForTimeout(2500);
}

async function visitAll(page: Page) {
  await visit(page, "/join");
  if (!FAMILY_CODE) return;
  await establishSession(page, FAMILY_CODE, DEVICE);
  for (const path of SIGNED_IN_PAGES) await visit(page, path);
}

const registered = (page: Page) =>
  page
    .evaluate(() => (window as unknown as { __swRegisterCalls?: number }).__swRegisterCalls ?? 0)
    .catch(() => 0);

test.describe("PWA without a service worker", () => {
  // Four page loads, each given time to register; a cold dev server compiles
  // each route on first visit.
  test.describe.configure({ timeout: 120_000 });

  test.describe("blocked by the browser context", () => {
    test.use({ serviceWorkers: "block" });

    test("no [PWA] error on any page", async ({ page }) => {
      const errors = collectPwaErrors(page);
      await visitAll(page);
      expect(errors).toEqual([]);
    });
  });

  test("register() resolving to nothing logs no [PWA] error", async ({ page }) => {
    await page.addInitScript(() => {
      // What Playwright's block installs: a register() with no registration.
      navigator.serviceWorker.register = (async () => undefined) as unknown as ServiceWorkerContainer["register"];
    });
    await countRegisterCalls(page);
    const errors = collectPwaErrors(page);
    await visitAll(page);
    await expect.poll(() => registered(page)).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });

  test("register() rejecting (self-signed cert, http on a LAN IP) logs no [PWA] error", async ({ page }) => {
    await page.addInitScript(() => {
      navigator.serviceWorker.register = (async () => {
        throw new DOMException("Failed to register a ServiceWorker: An SSL certificate error occurred.", "SecurityError");
      }) as unknown as ServiceWorkerContainer["register"];
    });
    await countRegisterCalls(page);
    const errors = collectPwaErrors(page);
    await visitAll(page);
    await expect.poll(() => registered(page)).toBeGreaterThan(0);
    expect(errors).toEqual([]);
  });

  test("no serviceWorker API at all logs no [PWA] error", async ({ page }) => {
    await page.addInitScript(() => {
      // `"serviceWorker" in navigator` must turn false, so it goes from the
      // prototype, where browsers define it.
      delete (Navigator.prototype as unknown as Record<string, unknown>).serviceWorker;
    });
    const errors = collectPwaErrors(page);
    await visitAll(page);
    // Proof the init script took; otherwise this case says nothing.
    await expect
      .poll(() => page.evaluate(() => "serviceWorker" in navigator).catch(() => null))
      .toBe(false);
    expect(errors).toEqual([]);
  });
});
