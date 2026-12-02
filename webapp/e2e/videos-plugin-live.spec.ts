import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "child_process";
import { createThrowawayFamily, deleteThrowawayFamily } from "./throwaway-family";
import { dbContainer } from "./whole-database";

/**
 * The Videos plugin's opt-in, over HTTP against a stack: a family that
 * has never touched the switch has no Videos in the navigation (the
 * manifest ships defaultEnabled: false); writing the saved choice —
 * what Settings → Plugins writes — brings the button in, and the page
 * lists the built-in streaming services. In a family of its own,
 * removed afterwards.
 */

const FAMILY_CODE = process.env.FAMILY_CODE;
test.skip(!FAMILY_CODE, "needs a running stack (FAMILY_CODE)");

function psql(sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-c", sql],
    { encoding: "utf8" },
  ).trim();
}

const sqlLit = (value: string) => `'${value.replace(/'/g, "''")}'`;

async function withFamily(page: Page, label: string, body: (familyId: string) => Promise<void>) {
  await page.goto("/join", { waitUntil: "domcontentloaded" });
  const name = `claude-${label}-${test.info().project.name}-${Date.now()}`;
  const familyId = await createThrowawayFamily(page, name);
  try {
    await body(familyId);
  } finally {
    await deleteThrowawayFamily(page, familyId, name);
  }
}

test("videos ship off, and the saved switch turns them on", async ({ page }) => {
  test.setTimeout(120_000);
  await withFamily(page, "videosoptin", async (familyId) => {
    const videosLink = page.locator('nav a[href="/videos"]');

    // A fresh family: the board's own navigation is there, Videos is not.
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(page.locator('nav a[href="/todos"]')).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(2_000); // long enough for the plugin flags to settle
    await expect(videosLink).toHaveCount(0);

    // The saved choice Settings → Plugins writes: videos on.
    psql(
      `INSERT INTO settings (family_id, key, value) VALUES (${sqlLit(familyId)}, 'enabled_plugins', '{"videos": true}')`,
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(videosLink).toHaveCount(1, { timeout: 30_000 });

    // The page holds the five built-in services.
    await videosLink.first().click();
    await expect(page).toHaveURL(/\/videos$/, { timeout: 30_000 });
    for (const name of ["YouTube", "Netflix", "Prime Video", "Hulu", "Disney+"]) {
      await expect(
        page.locator("main a").filter({ hasText: name }).first(),
        `tile for ${name}`,
      ).toBeVisible({ timeout: 30_000 });
    }
    // In a browser tab a service opens in a new tab, so the board stays put.
    const netflix = page.locator("main a").filter({ hasText: "Netflix" }).first();
    await expect(netflix).toHaveAttribute("target", "_blank");
    await expect(netflix).toHaveAttribute("rel", "noopener noreferrer");
  });
});
