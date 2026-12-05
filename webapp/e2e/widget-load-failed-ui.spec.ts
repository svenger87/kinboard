import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { establishSession } from "./session";
import { dbContainer } from "./whole-database";

/**
 * A widget whose data did not load says so, instead of drawing its empty
 * state as if the answer had been "nothing": the week overview read "0
 * events" with seven empty days, the schedule "no lessons today", stonks and
 * photos asked to add a ticker or connect a source that was there all
 * along, and the bin card quietly vanished.
 *
 * The requests fail in the page (service worker blocked, so page.route sees
 * them first; every route counted, so a route that never fired cannot be why
 * the test is green). Checked on the built-in Home and on a designed Home's
 * boxes (/dev/home-rest-widgets). In a family of its own, removed with its
 * device afterwards. WIDGET_ERROR_SHOTS keeps screenshots; run it under
 * `--project=webkit` too, at the phone width and the 1080x1920 wall.
 */

test.skip(!process.env.FAMILY_CODE, "needs FAMILY_CODE: a running stack");

const FAMILY = "c1a0de00-0709-4000-8000-0000000007e1";
const CHILD = "c1a0de00-0709-4000-8000-0000000007e2";
const JOIN_CODE = "CLAUDEUXER";
const DEVICE = "claude-ux-errors-widgets";

function psql(sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-v", "ON_ERROR_STOP=1"],
    { input: sql, encoding: "utf8" },
  ).trim();
}

function purge() {
  psql(`SELECT set_config('kinboard.hard_delete', 'on', false);
    DELETE FROM devices WHERE family_id = '${FAMILY}' OR hardware_id = 'e2e-${DEVICE}';
    DELETE FROM families WHERE id = '${FAMILY}';
    DELETE FROM people WHERE id = '${CHILD}';`);
}

test.beforeAll(() => {
  purge();
  const visible = JSON.stringify({ weekOverview: true, wasteCollection: true, schedule: true, stonks: true, photos: true, notifications: true });
  psql(`INSERT INTO families (id, name, join_code, setup_completed) VALUES ('${FAMILY}', 'claude-ux-errors', '${JOIN_CODE}', true);
    INSERT INTO people (id, family_id, name, is_child, color) VALUES ('${CHILD}', '${FAMILY}', 'claude-ux-errors-Mia', true, '#56B6E8');
    INSERT INTO settings (family_id, key, value) VALUES ('${FAMILY}', 'widget_visibility', '${visible}');
    INSERT INTO settings (family_id, key, value) VALUES ('${FAMILY}', 'photo_source', '{"source":"upload"}');
    INSERT INTO settings (family_id, key, value) VALUES ('${FAMILY}', 'screensaver', '{"screensaverTimeout":0}');`);
});

test.afterAll(() => {
  purge();
  expect(psql(`SELECT count(*) FROM families WHERE id = '${FAMILY}'`)).toBe("0");
  expect(psql(`SELECT count(*) FROM devices WHERE hardware_id = 'e2e-${DEVICE}'`)).toBe("0");
});

test.use({ serviceWorkers: "block" });

/** Every request the widgets in question make for their data, answered 500. */
async function failData(page: Page) {
  const hits = { events: 0, schedules: 0, tickers: 0, photos: 0, notifications: 0, subscribed: 0 };
  const fail = (key: Exclude<keyof typeof hits, "subscribed">) => (route: Parameters<Parameters<Page["route"]>[1]>[0]) => {
    hits[key]++;
    return route.fulfill({ status: 500, json: { message: "claude-ux-errors: failed on purpose" } });
  };
  await page.route(/\/rest\/v1\/events\?/, fail("events"));
  await page.route(/\/rest\/v1\/schedules\?/, fail("schedules"));
  await page.route(/\/api\/tickers\?/, fail("tickers"));
  await page.route(/\/api\/photos\?family_id=/, fail("photos"));
  await page.route(/\/rest\/v1\/device_notifications\?/, fail("notifications"));
  // The notifications card shows its "this screen gets none" note before
  // anything else, so this screen is told it has a subscription.
  await page.route(/\/rest\/v1\/push_subscriptions\?/, (route) => {
    hits.subscribed++;
    return route.fulfill({ json: [{ id: "claude-ux-errors-sub" }] });
  });
  return hits;
}

async function shot(page: Page, name: string, engine: string) {
  const dir = process.env.WIDGET_ERROR_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${engine}-${name}.png`), fullPage: true });
}

for (const [label, viewport] of [
  ["phone", { width: 390, height: 844 }],
  ["wall", { width: 1080, height: 1920 }],
] as const) {
  test(`built-in Home, ${label}: failed widgets say so instead of showing nothing`, async ({ page }, info) => {
    // Retries with backoff (React Query's three) come before the error state.
    test.setTimeout(180_000);
    await page.setViewportSize(viewport);
    const hits = await failData(page);
    await establishSession(page, JOIN_CODE, DEVICE);
    await page.goto("/", { waitUntil: "domcontentloaded" });

    const failed = page.getByTestId("widget-load-failed");
    // Week overview, bins, schedule, stonks, photos, notifications.
    await expect(failed).toHaveCount(6, { timeout: 90_000 });
    for (let i = 0; i < 6; i++) await expect(failed.nth(i)).toContainText("Failed to load");
    // The week overview's day grid and its "0 events" are not drawn.
    await expect(page.getByText(/^0 events$/)).toHaveCount(0);
    await shot(page, `builtin-${label}`, info.project.name);

    expect(hits.events, "the events request never failed: the week overview is not under test").toBeGreaterThan(0);
    expect(hits.schedules).toBeGreaterThan(0);
    expect(hits.tickers).toBeGreaterThan(0);
    expect(hits.photos).toBeGreaterThan(0);
    expect(hits.notifications).toBeGreaterThan(0);
    expect(hits.subscribed).toBeGreaterThan(0);
  });
}

test("designed Home boxes: failed widgets say so instead of showing nothing", async ({ page }, info) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1080, height: 1920 });
  const hits = await failData(page);
  await establishSession(page, JOIN_CODE, DEVICE);
  await page.goto("/dev/home-rest-widgets?size=large", { waitUntil: "domcontentloaded" });
  // A production build (CI's stack) draws its 404 page for /dev pages, and
  // with a status of 200: the page has started streaming when notFound() runs.
  const grid = page.getByTestId("home-rest-grid");
  const notFound = page.getByText("404", { exact: true });
  await expect(grid.or(notFound)).toBeVisible({ timeout: 90_000 });
  test.skip(await notFound.isVisible(), "/dev/home-rest-widgets is served by `next dev` only; this server is a production build");
  await expect(grid).toBeVisible();

  for (const id of ["home-week-overview", "home-schedule", "home-stonks", "home-photos"]) {
    await expect(page.getByTestId(id), id).toContainText("Failed to load", { timeout: 90_000 });
  }
  await expect(page.getByTestId("week-day")).toHaveCount(0);
  await shot(page, "designed-wall", info.project.name);

  expect(hits.events).toBeGreaterThan(0);
  expect(hits.schedules).toBeGreaterThan(0);
  expect(hits.tickers).toBeGreaterThan(0);
  expect(hits.photos).toBeGreaterThan(0);
});
