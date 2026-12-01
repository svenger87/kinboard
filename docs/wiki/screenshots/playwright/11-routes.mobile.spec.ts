import { test } from "@playwright/test";
import { killAnimations, setTheme, pinClockToSchoolDay, waitForReady, snap, expectAuthed, prepare, gotoRetry } from "./helpers";

test.describe.configure({ timeout: 180_000 });

test.beforeEach(async ({ page }) => {
  await pinClockToSchoolDay(page);
  await setTheme(page);
  await killAnimations(page);
  await prepare(page);
});

/** Every phone page the wiki shows (images/mobile/), by its image name. */
const ROUTES: Array<{ path: string; names: string[] }> = [
  { path: "/",                       names: ["dashboard", "dashboard-portrait"] },
  { path: "/calendar",               names: ["calendar-month-view"] },
  { path: "/shopping",               names: ["shopping-list-mixed"] },
  { path: "/recipes",                names: ["recipes-library"] },
  { path: "/meals",                  names: ["meals-week-board"] },
  { path: "/todos",                  names: ["todos-overview"] },
  { path: "/notes",                  names: ["notes-page"] },
  { path: "/birthdays",              names: ["birthdays-year-ring"] },
  { path: "/schedule",               names: ["schedule-week-grid"] },
  { path: "/home-automation",        names: ["home-automation-rooms"] },
  { path: "/energy",                 names: ["energy-flow-diagram"] },
  { path: "/cameras",                names: ["cameras-grid"] },
  { path: "/settings/notifications", names: ["settings-notifications"] },
];

const only = process.env.ROUTES ? new Set(process.env.ROUTES.split(",")) : null;

for (const r of ROUTES.filter((r) => !only || r.names.some((n) => only.has(n)))) {
  test(`mobile ${r.path} → ${r.names.join(", ")}`, async ({ page }) => {
    await gotoRetry(page, r.path);
    // a camera grid is pictures with a few labels
    await waitForReady(page, r.path === "/cameras" ? 20 : 60);
    await expectAuthed(page);
    for (const name of r.names) await snap(page, name, { mobile: true });
  });
}
