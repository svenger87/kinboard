import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "child_process";
import { establishSession } from "./session";
import { dbContainer } from "./whole-database";

/**
 * The note for an install whose compose file still names the image by its
 * old name: Settings shows it when the server says so (`legacyImageName` from
 * /api/version-check, lib/image-name.ts), with the one line to change, and a
 * dismissal holds on this device across reloads. Never when the server says
 * no. Needs FAMILY_CODE; the decision itself is in env-rename.spec.ts.
 *
 * The answer is stubbed, so the service worker is blocked: it answers fetches
 * before page.route sees them, and the stub would silently not apply.
 */
const familyCode = process.env.FAMILY_CODE;
test.skip(!familyCode, "Set FAMILY_CODE for the local stack");
test.describe.configure({ mode: "serial" });
test.use({ serviceWorkers: "block" });
const DEVICE = "claude-legacy-image-notice";

test.afterAll(() => {
  if (!familyCode) return;
  execFileSync(
    "docker",
    ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-c",
      `DELETE FROM devices WHERE hardware_id LIKE 'e2e-${DEVICE}%'`],
    { encoding: "utf8" },
  );
});

async function stubVersionCheck(page: Page, legacyImageName: boolean, legacyImageKind: "compose" | "aio" | null = legacyImageName ? "compose" : null) {
  const hits = { count: 0 };
  await page.route("**/api/version-check", (route) => {
    hits.count++;
    return route.fulfill({
      json: {
        current: "1.18.0",
        latest: null,
        releaseUrl: null,
        publishedAt: null,
        updateAvailable: false,
        fetchedAt: new Date().toISOString(),
        legacyImageName,
        legacyImageKind,
      },
    });
  });
  return hits;
}

async function openSettings(page: Page, locale = "en") {
  await establishSession(page, familyCode!, DEVICE);
  const base = test.info().project.use.baseURL!;
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: base }]);
  await page.goto("/settings", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("settings-search-input")).toBeVisible({ timeout: 30_000 });
}

test("shows the line to change, and stays hidden on this device once dismissed", async ({ page }) => {
  const hits = await stubVersionCheck(page, true);
  await openSettings(page);

  const notice = page.getByTestId("legacy-image-notice");
  await expect(notice).toBeVisible({ timeout: 15_000 });
  await expect(notice).toContainText("Kinboard is now called Tiedenwerk");
  await expect(notice).toContainText("until version 2.0");
  await expect(page.getByTestId("legacy-image-notice-line")).toHaveText("image: ghcr.io/svenger87/tiedenwerk:latest");
  // Someone who already switched the image line learns what ends the note.
  await expect(page.getByTestId("legacy-image-notice-marker")).toHaveText("TIEDENWERK_IMAGE: tiedenwerk");

  await notice.getByRole("button", { name: "Got it" }).click();
  await expect(notice).toBeHidden();

  await page.reload({ waitUntil: "domcontentloaded" });
  // A dev server may recompile on the reload; it took 40 s once.
  await expect(page.getByTestId("settings-search-input")).toBeVisible({ timeout: 60_000 });
  // The server still says yes; the device said no.
  await expect.poll(() => hits.count).toBeGreaterThan(1);
  await expect(page.getByTestId("legacy-image-notice")).toHaveCount(0);
});

test("is in the screen's language", async ({ page }) => {
  await stubVersionCheck(page, true);
  await openSettings(page, "de");
  await expect(page.getByTestId("legacy-image-notice")).toContainText("Kinboard heißt jetzt Tiedenwerk", { timeout: 15_000 });
});

test("never shows when the server runs our compose file", async ({ page }) => {
  const hits = await stubVersionCheck(page, false);
  await openSettings(page);
  await expect.poll(() => hits.count).toBeGreaterThan(0);
  // Give the query time to land before asserting absence.
  await page.waitForTimeout(1_000);
  await expect(page.getByTestId("legacy-image-notice")).toHaveCount(0);
});

test("an all-in-one container gets the image and the variable, not a compose line", async ({ page }) => {
  const hits = await stubVersionCheck(page, true, "aio");
  await openSettings(page);
  const notice = page.getByTestId("legacy-image-notice");
  await expect(notice).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => hits.count).toBeGreaterThan(0);
  await expect(notice).toContainText("kinboard-aio");
  await expect(notice).not.toContainText("compose");
  await expect(page.getByTestId("legacy-image-notice-line")).toHaveText("ghcr.io/svenger87/tiedenwerk-aio:latest");
  await expect(page.getByTestId("legacy-image-notice-marker")).toHaveText("TIEDENWERK_IMAGE=tiedenwerk");
});
