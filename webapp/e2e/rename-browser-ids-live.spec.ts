import { test, expect, request as playwrightRequest } from "@playwright/test";
import { postJoin } from "./session";

/**
 * A screen signed in before the rename stays signed in after the update and
 * keeps its local preferences.
 *
 * The browser starts exactly as an install before the rename left it: the
 * session as `kinboard_session` (HttpOnly), the family store as
 * `family-calendar-storage`, preferences under `kinboard…` keys. It loads the
 * app and must land signed in, with the preference applied, holding the new
 * names and not the old ones. e2e/rename-browser-ids.spec.ts has the pieces
 * without a server.
 *
 * Needs a running app with a family to join (FAMILY_CODE); the device it
 * creates is named claude-rename-*, so
 *   DELETE FROM devices WHERE hardware_id LIKE 'claude-rename-%'
 * clears it.
 */

const FAMILY_CODE = process.env.FAMILY_CODE;

test.describe("a device from before the rename", () => {
  test.skip(!FAMILY_CODE, "FAMILY_CODE is not set: there is no family to join");

  test("stays signed in, keeps its preferences, and ends up with the new names", async ({ browser, baseURL }) => {
    test.setTimeout(120_000);
    const origin = new URL(baseURL!).origin;

    // Sign a device in the way the join screen does, and take its token.
    const api = await playwrightRequest.newContext({ baseURL: origin });
    const hardwareId = `claude-rename-${Date.now()}`;
    const join = await postJoin(api, { joinCode: FAMILY_CODE, hardwareId, deviceName: "claude-rename" });
    expect(join.status(), await join.text()).toBe(200);
    const joined = (await join.json()) as { family: { id: string }; device: { id: string } };
    const token = (await api.storageState()).cookies.find((c) => c.name === "tiedenwerk_session")?.value;
    expect(token, "join sets the session cookie under the new name").toBeTruthy();
    await api.dispose();

    // The server alone: only the old cookie, on a route behind the session.
    const old = await playwrightRequest.newContext({
      baseURL: origin,
      extraHTTPHeaders: { cookie: `kinboard_session=${token}` },
    });
    const tokenRes = await old.get("/api/session/token");
    // (It answers 200 either way; the family is what shows the session was taken.)
    expect(((await tokenRes.json()) as { familyId: string | null }).familyId, "a route behind the session accepts the old cookie").toBe(joined.family.id);
    const reissued = tokenRes.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie").map((h) => h.value);
    expect(reissued.some((c) => c.startsWith(`tiedenwerk_session=${token};`)), reissued.join("\n")).toBe(true);
    await old.dispose();

    // The browser, exactly as an install before the rename left it.
    const store = { state: { family: joined.family, device: joined.device }, version: 0 };
    const context = await browser.newContext({
      baseURL: origin,
      serviceWorkers: "block",
      storageState: {
        cookies: [
          { name: "kinboard_session", value: token!, domain: new URL(origin).hostname, path: "/", expires: Date.now() / 1000 + 86400 * 300, httpOnly: true, secure: false, sameSite: "Lax" },
          { name: "family-calendar-storage", value: encodeURIComponent(JSON.stringify(store)), domain: new URL(origin).hostname, path: "/", expires: Date.now() / 1000 + 86400 * 300, httpOnly: false, secure: false, sameSite: "Lax" },
        ],
        origins: [
          {
            origin,
            localStorage: [
              { name: "kinboard_motion", value: "off" },
              { name: "kinboard:getting_started_collapsed", value: "1" },
              { name: "kinboard:plugin_discover_dismissed:example", value: "1" },
            ],
          },
        ],
      },
    });
    const page = await context.newPage();
    try {
      await page.goto("/", { waitUntil: "domcontentloaded" });
      // The app re-navigates once after load (CLAUDE.md, WebKit): let it settle.
      await page.waitForTimeout(5000);

      expect(new URL(page.url()).pathname, "signed in: not sent to the join screen").not.toMatch(/^\/(join|welcome)/);
      // The preference took effect before the first paint, read from its new key.
      expect(await page.evaluate(() => document.documentElement.getAttribute("data-motion"))).toBe("off");

      // The app's own session-bound calls work from here.
      const fromPage = await page.evaluate(async () => ((await (await fetch("/api/session/token")).json()) as { familyId: string | null }).familyId);
      expect(fromPage).toBe(joined.family.id);

      const cookies = await context.cookies();
      const byName = (n: string) => cookies.find((c) => c.name === n);
      expect(byName("tiedenwerk_session")?.value, "the session is re-issued under the new name").toBe(token);
      expect(byName("tiedenwerk_session")?.httpOnly).toBe(true);
      expect(byName("tiedenwerk_session")!.expires, "and lives about a year").toBeGreaterThan(Date.now() / 1000 + 360 * 86400);
      expect(byName("kinboard_session"), "the old session cookie is gone").toBeUndefined();
      expect(JSON.parse(decodeURIComponent(byName("tiedenwerk-family")!.value)).state.device.id).toBe(joined.device.id);
      expect(byName("family-calendar-storage"), "the old store cookie is gone").toBeUndefined();

      const local = await page.evaluate(() => ({ ...localStorage }));
      expect(local.tiedenwerk_motion).toBe("off");
      expect(local["tiedenwerk:getting_started_collapsed"]).toBe("1");
      expect(local["tiedenwerk:plugin_discover_dismissed:example"]).toBe("1");
      expect(Object.keys(local).filter((k) => k.startsWith("kinboard"))).toEqual([]);

      // And it stays that way across a reload with only the new names.
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForTimeout(4000);
      expect(new URL(page.url()).pathname).not.toMatch(/^\/(join|welcome)/);
    } finally {
      await context.close();
    }
  });
});
