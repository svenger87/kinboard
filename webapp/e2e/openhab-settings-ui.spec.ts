import { expect, test } from "@playwright/test";
import { createThrowawayFamily, deleteThrowawayFamily, gotoAfterJoin } from "./throwaway-family";

/**
 * Settings → openHAB and the setup step's "Which smart home do you use?"
 * (RFC-013 §6.3), in a real browser against the running server, with
 * openHAB itself stubbed at the server's /api/openhab answer.
 *
 * The stub is counted: the PWA service worker answers fetches before
 * page.route sees them, so it is blocked, and `hits` proves the stub is what
 * the page showed.
 */

const FAMILY_CODE = process.env.FAMILY_CODE ?? "";
test.skip(!FAMILY_CODE, "needs a running stack");
test.use({ serviceWorkers: "block" });

const ANSWER = { connected: true, version: "4.3.11", items: 30, open_without_credentials: true };

test("a connected openHAB shows its version and item count, and warns when it answers without a token", async ({ page, baseURL }, testInfo) => {
  const familyName = `openhab-settings-${testInfo.project.name}-${Date.now()}`;
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL ?? "http://localhost:3000" }]);
  await page.goto("/join", { waitUntil: "domcontentloaded" });
  const familyId = await createThrowawayFamily(page, familyName);
  let hits = 0;
  try {
    await gotoAfterJoin(page, "/settings/openhab");
    const saved = await page.evaluate(async (familyId) => {
      const res = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          family_id: familyId,
          key: "openhab",
          value: { url: "http://openhab.invalid:8080", api_token: "oh.e2e.not-a-real-token" },
        }),
      });
      return { status: res.status, body: await res.json() };
    }, familyId);
    expect(saved.status).toBe(200);
    // The answer to the browser carries the sentinel, never the token.
    expect(saved.body.value.api_token).toBe("__secret_stored__");

    await page.route(/\/api\/openhab\?family_id=/, async (route) => {
      hits++;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(ANSWER) });
    });
    await page.reload({ waitUntil: "domcontentloaded" });

    const status = page.getByTestId("openhab-status");
    await expect(status.getByText("Connected", { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(status.getByText("http://openhab.invalid:8080")).toBeVisible();
    await expect(status.getByText(/4\.3\.11/)).toBeVisible();
    const warning = page.getByTestId("openhab-open-warning");
    await expect(warning).toBeVisible();
    await expect(warning).toContainText("openHAB also answers without a token");
    expect(hits).toBeGreaterThan(0);

    // The warning is a readable box, not squeezed: it spans the column.
    const [warningBox, statusBox] = await Promise.all([warning.boundingBox(), status.boundingBox()]);
    expect(warningBox && statusBox).toBeTruthy();
    if (warningBox && statusBox) {
      expect(Math.abs(warningBox.width - statusBox.width)).toBeLessThan(4);
      expect(warningBox.y).toBeGreaterThanOrEqual(statusBox.y + statusBox.height);
    }
    expect(await page.locator("body").innerText()).not.toContain("oh.e2e.not-a-real-token");
  } finally {
    await deleteThrowawayFamily(page, familyId, familyName);
  }
});

test("the setup step offers openHAB beside Home Assistant and tests it", async ({ page, baseURL }, testInfo) => {
  const familyName = `openhab-setup-${testInfo.project.name}-${Date.now()}`;
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL ?? "http://localhost:3000" }]);
  await page.goto("/join", { waitUntil: "domcontentloaded" });
  const familyId = await createThrowawayFamily(page, familyName);
  let hits = 0;
  let sent: Record<string, unknown> | null = null;
  try {
    await page.route(/\/api\/openhab$/, async (route) => {
      hits++;
      sent = route.request().postDataJSON();
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(ANSWER) });
    });
    await gotoAfterJoin(page, "/setup/homeassistant");

    // Home Assistant is the default, with the form this step always had.
    await expect(page.getByTestId("smart-home-ha")).toHaveAttribute("aria-checked", "true", { timeout: 60_000 });
    await expect(page.getByRole("heading", { name: "Connect Home Assistant" })).toBeVisible();

    await page.getByTestId("smart-home-openhab").click();
    await expect(page.getByRole("heading", { name: "Connect openHAB" })).toBeVisible();
    await page.locator("#openhab-url").fill("http://openhab.invalid:8080/");
    await page.locator("#openhab-token").fill("oh.e2e.not-a-real-token");
    await page.getByRole("button", { name: "Test connection" }).click();
    await expect(page.getByText("Connected to openHAB 4.3.11 (30 items)")).toBeVisible();
    await expect(page.getByText(/answered without the token/)).toBeVisible();
    expect(hits).toBe(1);
    // The trailing slash is dropped before anything is sent.
    expect(sent).toEqual({ url: "http://openhab.invalid:8080", api_token: "oh.e2e.not-a-real-token" });
  } finally {
    await deleteThrowawayFamily(page, familyId, familyName);
  }
});
