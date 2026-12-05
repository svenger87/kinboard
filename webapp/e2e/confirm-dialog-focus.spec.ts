import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createThrowawayFamily, deleteThrowawayFamily, gotoAfterJoin } from "./throwaway-family";
import { dbContainer } from "./whole-database";

/**
 * Where focus goes when a confirmation closes (components/confirm-dialog.tsx).
 *
 * Radix puts focus back only for a dialog with its own trigger. Nearly every
 * confirmation here opens from state instead (a row's delete button, a menu
 * item, a step in another dialog), and every one of those left focus on
 * <body> after Escape, Cancel or confirming: the next Tab started from the
 * top of the page and a screen reader lost its place. Measured on the three
 * kinds below in Chromium and WebKit before the fix: <body> in all eighteen.
 *
 * Each test marks the control it opens the dialog from, closes it, waits for
 * the dialog to be gone (not a fixed delay: the close animates), and asks
 * where focus is.
 */

const FAMILY_CODE = process.env.FAMILY_CODE;
test.skip(!FAMILY_CODE, "needs a running stack (FAMILY_CODE)");
// The PWA service worker can answer the list's refetch from its cache, so a
// deleted row stays on screen and the test would be timing the worker.
test.use({ serviceWorkers: "block" });

function psql(sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-c", sql],
    { encoding: "utf8" },
  ).trim();
}

// Labels from the catalogues, so the family's language doesn't matter.
const bundles = ["en", "de", "fr", "zh"].map((l) =>
  JSON.parse(readFileSync(join(__dirname, "..", "messages", `${l}.json`), "utf8")),
);
const label = (path: string) => {
  const words = bundles.map((b) => path.split(".").reduce((n, k) => n?.[k], b) as string);
  return new RegExp(`^(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`);
};

async function withFamily(page: Page, name: string, body: (familyId: string) => Promise<void>) {
  await page.goto("/join", { waitUntil: "domcontentloaded" });
  const family = `claude-${name}-${test.info().project.name}-${Date.now()}`;
  const familyId = await createThrowawayFamily(page, family);
  try {
    await body(familyId);
  } finally {
    await deleteThrowawayFamily(page, familyId, family);
  }
}

/** What has focus: "opener" for the marked control, "main", "body", or the element. */
function focused(page: Page) {
  return page.evaluate(() => {
    const a = document.activeElement;
    if (!a || a === document.body) return "body";
    if (a.hasAttribute("data-opener")) return "opener";
    if (a.tagName === "MAIN") return "main";
    return `${a.tagName} ${(a.getAttribute("aria-label") || a.textContent || "").trim().slice(0, 30)}`;
  });
}

/**
 * Opens a page and waits for the seeded rows to show. Right after a join the
 * app may already have fetched the list (empty) on the page it lands on, so
 * a first visit can show none of the rows inserted a moment later.
 */
async function gotoWithRows(page: Page, path: string, row: ReturnType<Page["locator"]>) {
  await expect(async () => {
    await gotoAfterJoin(page, path);
    await expect(row).toBeVisible({ timeout: 15_000 });
  }).toPass({ timeout: 90_000 });
}

async function openFrom(page: Page, opener: ReturnType<Page["locator"]>) {
  await opener.evaluate((el) => {
    document.querySelectorAll("[data-opener]").forEach((e) => e.removeAttribute("data-opener"));
    el.setAttribute("data-opener", "");
  });
  await opener.focus();
  await page.keyboard.press("Enter");
}

async function close(page: Page, how: "escape" | "cancel" | "confirm") {
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  if (how === "escape") await page.keyboard.press("Escape");
  else if (how === "cancel") await dialog.getByRole("button", { name: label("common.cancel") }).click();
  else await dialog.getByRole("button").last().click();
  await expect(dialog).toHaveCount(0);
}

test("a row's delete: back on its button, and on the page once the row is gone", async ({ page }) => {
  test.setTimeout(180_000);
  await withFamily(page, "focus-notes", async (familyId) => {
    psql(`INSERT INTO notes (family_id, content) SELECT '${familyId}', 'note ' || g FROM generate_series(1, 3) g`);
    const del = page.getByRole("button", { name: label("notes.deleteAria") }).first();
    await gotoWithRows(page, "/notes", del);
    for (const how of ["escape", "cancel"] as const) {
      await openFrom(page, del);
      await close(page, how);
      await expect.poll(() => focused(page), `after ${how}`).toBe("opener");
    }
    await openFrom(page, del);
    await close(page, "confirm");
    await expect(page.getByRole("button", { name: label("notes.deleteAria") })).toHaveCount(2, { timeout: 30_000 });
    await expect.poll(() => focused(page), "after the delete").toBe("main");
  });
});

test("a menu item's delete: back on the menu's button", async ({ page }) => {
  test.setTimeout(180_000);
  await withFamily(page, "focus-meals", async (familyId) => {
    // The page asks for the dates on screen, not a plan's week, so one plan row does.
    psql(
      `WITH plan AS (INSERT INTO meal_plans (family_id, week_start) VALUES ('${familyId}', current_date) RETURNING id)
       INSERT INTO meal_plan_entries (meal_plan_id, date, meal_type, note) SELECT id, current_date, 'dinner', 'soup' FROM plan`,
    );
    const options = page.getByRole("button", { name: label("meals.entryOptionsAria") }).first();
    await gotoWithRows(page, "/meals", options);
    for (const how of ["escape", "cancel"] as const) {
      await openFrom(page, options);
      await page.getByRole("menuitem", { name: label("meals.menuDelete") }).click();
      await close(page, how);
      await expect.poll(() => focused(page), `after ${how}`).toBe("opener");
    }
  });
});

test("a confirmation that is a step in another dialog: back on the button that started it", async ({ page }) => {
  test.setTimeout(180_000);
  await withFamily(page, "focus-regen", async () => {
    await gotoAfterJoin(page, "/settings#family");
    const regen = page.getByRole("button", { name: label("settings.regenerateCode") }).first();
    await expect(regen).toBeVisible({ timeout: 30_000 });
    for (const how of ["escape", "cancel", "confirm"] as const) {
      await openFrom(page, regen);
      await page.getByRole("dialog").getByRole("button", { name: label("settings.ttl1h") }).click();
      await close(page, how);
      await expect.poll(() => focused(page), `after ${how}`).toBe("opener");
    }
  });
});
