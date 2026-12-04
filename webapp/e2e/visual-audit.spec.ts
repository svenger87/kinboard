/**
 * Visual audit script for the Tiedenwerk webapp.
 *
 * Establishes a family session once per worker from FAMILY_CODE, then
 * screenshots every page in a fresh context with those cookies. Screenshots
 * land in e2e/screenshots/.
 *
 * Usage:
 *   FAMILY_CODE=ABC123 npx playwright test e2e/visual-audit.spec.ts --project=desktop
 *   FAMILY_CODE=ABC123 npx playwright test e2e/visual-audit.spec.ts --project=mobile
 *   FAMILY_CODE=ABC123 npx playwright test e2e/visual-audit.spec.ts   # both
 */

import { test, expect } from "@playwright/test";
import path from "path";
import { establishSession } from "./session";

// Without a family there is nothing to screenshot. This skips rather than
// throws: an import-time throw stops Playwright collecting every other spec
// file too, so a bare `npx playwright test` on a fresh clone found 0 tests.
const FAMILY_CODE = process.env.FAMILY_CODE ?? "";
const DEVICE_NAME = "Tiedenwerk Visual Audit";
const SCREENSHOT_DIR = path.join(__dirname, "screenshots");

// Authenticated routes that render without a record ID.
const ROUTES = [
  "/",
  "/calendar",
  "/todos",
  "/meals",
  "/recipes",
  "/recipes/new",
  "/recipes/search",
  "/shopping",
  "/birthdays",
  "/weather",
  "/energy",
  "/home-automation",
  "/cameras",
  "/schedule",
  "/media",
  "/photos",
  "/news",
  "/notes",
  "/pocket-money",
  "/stonks",
  "/vehicles",
  "/settings",
  "/settings/people",
  "/settings/devices",
  "/settings/theme",
  "/settings/language",
  "/settings/navigation",
  "/settings/widgets",
  "/settings/integrations",
  "/settings/calendar",
  "/settings/caldav",
  "/settings/ics",
  "/settings/weather",
  "/settings/google",
  "/settings/homeassistant",
  "/settings/homeassistant/rooms",
  "/settings/vehicles",
  "/settings/media-players",
  "/settings/photos",
  "/settings/news",
  "/settings/pocket-money",
  "/settings/stonks",
  "/settings/cameras",
  "/settings/screensaver",
  "/settings/notifications",
  "/settings/schedule",
  "/settings/bring",
  "/settings/catalogue",
  "/settings/plugins",
  "/settings/recycle-bin",
  "/settings/hints",
];

test.describe("Visual Audit", () => {
  test.describe.configure({ mode: "serial" });
  test.skip(!FAMILY_CODE, "FAMILY_CODE must be set to a family join code on a running stack");

  test.beforeEach(async ({ page, context }) => {
    await establishSession(page, FAMILY_CODE, DEVICE_NAME);
    const cookieNames = (await context.cookies()).map((cookie) => cookie.name);
    expect(cookieNames, "audit must establish both session cookies before capture").toEqual(
      expect.arrayContaining(["tiedenwerk_session", "tiedenwerk-family"]),
    );
  });

  for (const route of ROUTES) {
    test(`capture ${route}`, async ({ page }, testInfo) => {
      const browserErrors: string[] = [];
      const requestErrors: string[] = [];
      const serverErrors: string[] = [];
      const appOrigin = new URL(testInfo.project.use.baseURL as string).origin;
      page.on("pageerror", (error) => browserErrors.push(error.message));
      page.on("console", (message) => {
        if (
          message.type() === "error" &&
          !message.text().startsWith("Failed to load resource:")
        ) {
          browserErrors.push(message.text());
        }
      });
      page.on("response", (response) => {
        const url = new URL(response.url());
        if (url.origin !== appOrigin || response.status() < 400) return;
        if (response.status() >= 500) {
          serverErrors.push(`${response.status()} ${url.pathname}`);
        } else if (response.request().resourceType() !== "document") {
          requestErrors.push(`${response.status()} ${url.pathname}`);
        }
      });
      const navigation = await page.goto(route);
      test.skip(navigation?.status() === 404, `${route} is unavailable for this family's plugin configuration`);
      await page.waitForLoadState("networkidle");
      await expect(page, `${route} redirected away from the authenticated page`).toHaveURL(
        new RegExp(`${route.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/?$`),
      );
      await expect
        .poll(
          async () => {
            const text = (await page.locator("body").innerText())
              .replace(/skip to main content/i, "")
              .trim();
            return text.length > 0 && !/^loading[….]*$/i.test(text);
          },
          { timeout: 15_000, message: `${route} remained on an empty or loading shell` },
        )
        .toBe(true);
      await page.waitForTimeout(300);

      const viewport = await page.evaluate(() => ({
        clientWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
      }));
      expect(
        viewport.scrollWidth,
        `${route} overflows the viewport horizontally (${viewport.scrollWidth}px > ${viewport.clientWidth}px)`,
      ).toBeLessThanOrEqual(viewport.clientWidth);

      const safeName = route === "/" ? "dashboard" : route.replace(/\//g, "_").slice(1);
      const project = testInfo.project.name;

      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, project, `${safeName}.png`),
        fullPage: true,
      });

      if (project === "mobile") {
        await page.setViewportSize({ width: 320, height: 700 });
        await page.waitForTimeout(100);
        const compactViewport = await page.evaluate(() => ({
          clientWidth: document.documentElement.clientWidth,
          scrollWidth: document.documentElement.scrollWidth,
        }));
        expect(
          compactViewport.scrollWidth,
          `${route} overflows a compact phone (${compactViewport.scrollWidth}px > ${compactViewport.clientWidth}px)`,
        ).toBeLessThanOrEqual(compactViewport.clientWidth);
      }

      expect(browserErrors, `${route} emitted browser errors`).toEqual([]);
      expect(requestErrors, `${route} received failed subrequests`).toEqual([]);
      expect(serverErrors, `${route} received server errors`).toEqual([]);
    });
  }
});
