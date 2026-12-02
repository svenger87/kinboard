import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "child_process";
import { createThrowawayFamily, deleteThrowawayFamily } from "./throwaway-family";
import { dbContainer } from "./whole-database";

/**
 * The Games plugin's opt-in, over HTTP against a stack: a family that has
 * never touched the switch has no Games in the navigation (the manifest
 * ships defaultEnabled: false); writing the saved choice — what
 * Settings → Plugins writes — brings the button and the shelf in, with
 * all six games. In a family of its own, removed afterwards.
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

test("games ship off, and the saved switch turns them on", async ({ page }) => {
  test.setTimeout(120_000);
  await withFamily(page, "gamesoptin", async (familyId) => {
    const gamesLink = page.locator('nav a[href="/games"]');

    // A fresh family: the board's own navigation is there, Games is not.
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(page.locator('nav a[href="/todos"]')).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(2_000); // long enough for the plugin flags to settle
    await expect(gamesLink).toHaveCount(0);

    // The saved choice Settings → Plugins writes: games on.
    psql(
      `INSERT INTO settings (family_id, key, value) VALUES (${sqlLit(familyId)}, 'enabled_plugins', '{"games": true}')`,
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(gamesLink).toHaveCount(1, { timeout: 30_000 });

    // The shelf holds all six games.
    await gamesLink.first().click();
    await expect(page).toHaveURL(/\/games$/, { timeout: 30_000 });
    for (const id of ["jigsaw", "minesweeper", "sudoku", "wordle", "trivia", "solitaire"]) {
      await expect(page.locator(`a[href="/games/${id}"]`).first()).toBeVisible({ timeout: 30_000 });
    }
  });
});
