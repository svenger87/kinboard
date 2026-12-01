import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DESKTOP_ENDPOINT_PREFIX, desktopEndpoint, desktopRow, inboxWait, isDesktopTarget, oneTargetPerDevice, safeDesktopPath,
} from "../src/lib/notifications/desktop";
import type { DesktopOutbox } from "../src/lib/notifications/desktop-outbox";
import { deliverToDesktop, sendPushToMultiple, type DatabaseSubscription } from "../src/lib/push-sender";
import { eligibleSubscriptions } from "../src/lib/notifications/delivery";
import { refusedBySystem } from "../src/lib/desktop-bridge";
import { REWARD_DECIDED, REWARD_REQUESTED, audienceFor, filterAudience } from "../src/lib/notifications/rewards";

/**
 * System notifications in the desktop app (RFC-025 §14): a device that turns
 * them on in the app is a row in push_subscriptions like a browser, and the
 * notification goes to the outbox instead of a push service. These hold the
 * targeting -- the same switches, quiet hours and people as web push, one
 * delivery per device -- and the routes' rule that the device and family
 * come from the session. The outbox's own SQL (handed out once, the family,
 * a device switched off, a removed device) is desktop-notifications-db.spec.ts.
 */

const FAMILY = "11111111-1111-4111-8111-111111111111";
const PC = "dddddddd-dddd-4ddd-8ddd-000000000001";
const PHONE = "dddddddd-dddd-4ddd-8ddd-000000000002";
const KID_PC = "dddddddd-dddd-4ddd-8ddd-000000000003";
const WALL = "dddddddd-dddd-4ddd-8ddd-000000000004";
const MIA = "eeeeeeee-eeee-4eee-8eee-000000000001";

function web(device: string, n = 1): DatabaseSubscription {
  return {
    id: `web-${device}-${n}`, device_id: device, family_id: FAMILY,
    endpoint: `https://push.example/${device}/${n}`, p256dh_key: "k", auth_key: "a", is_active: true,
  };
}

function desktop(device: string): DatabaseSubscription {
  return {
    id: `desktop-${device}`, device_id: device, family_id: FAMILY,
    endpoint: desktopEndpoint(device), p256dh_key: "", auth_key: "", is_active: true,
  };
}

function fakeOutbox(fail = false) {
  const queued: Parameters<DesktopOutbox["enqueue"]>[0] = [];
  const outbox: DesktopOutbox = {
    async enqueue(rows) {
      if (fail) throw new Error("database down");
      queued.push(...rows);
    },
    async claim() { return []; },
    async discard() {},
    async sweep() {},
    async waitFor() {},
  };
  return { outbox, queued };
}

const read = (...parts: string[]) => readFileSync(join(__dirname, "..", ...parts), "utf8");

test.describe("which rows are a desktop app's", () => {
  test("the endpoint names the device and cannot be a push service's", () => {
    expect(desktopEndpoint(PC)).toBe(`tiedenwerk-desktop:${PC}`);
    expect(isDesktopTarget(desktop(PC))).toBe(true);
    expect(isDesktopTarget(web(PC))).toBe(false);
    expect(isDesktopTarget({ endpoint: null })).toBe(false);
    // The migration's SQL uses the same prefix.
    expect(read("docker", "migrations", "101_desktop_notifications.sql")).toContain(`'${DESKTOP_ENDPOINT_PREFIX}'`);
  });

  test("a browser cannot register a desktop row through web push's subscribe", () => {
    const route = read("src", "app", "api", "notifications", "subscribe", "route.ts");
    const guard = route.indexOf("if (isDesktopTarget(subscription))");
    expect(guard).toBeGreaterThan(-1);
    // Refused before anything is read or written.
    expect(guard).toBeLessThan(route.indexOf("createAdminClient()"));
  });
});

test.describe("one delivery per device", () => {
  test("a device with the app on gets the notification there, not also as web push", () => {
    const out = oneTargetPerDevice([web(PC), desktop(PC), web(PHONE)]);
    expect(out.map((s) => s.id)).toEqual([`desktop-${PC}`, `web-${PHONE}-1`]);
  });

  test("devices without the app keep every row they had", () => {
    const rows = [web(PHONE, 1), web(PHONE, 2), web(KID_PC)];
    expect(oneTargetPerDevice(rows)).toEqual(rows);
  });

  test("a desktop row twice for one device is delivered once", () => {
    expect(oneTargetPerDevice([desktop(PC), { ...desktop(PC), id: "again" }])).toHaveLength(1);
  });

  test("the sender delivers a mixed batch once per device, the app's to the outbox", async () => {
    const { outbox, queued } = fakeOutbox();
    // No VAPID keys in this process: a browser row fails without deactivating.
    const result = await sendPushToMultiple([web(PC), desktop(PC), desktop(KID_PC), web(PHONE)], {
      title: "Milk", body: "added", url: "/einkaufen", tag: "shopping-update",
    }, outbox, { async record() {}, async sweep() {} });
    expect(queued.map((r) => r.device_id).sort()).toEqual([KID_PC, PC].sort());
    expect(queued.find((r) => r.device_id === PC)).toEqual({
      family_id: FAMILY, device_id: PC, title: "Milk", body: "added", url: "/einkaufen", tag: "shopping-update",
    });
    expect(result.sent).toBe(2);
    expect(result.failed).toBe(1);
    expect(result.deactivated).toEqual([]);
  });

  test("an outbox that fails deactivates nothing: it is our database, not the device", async () => {
    const { outbox } = fakeOutbox(true);
    const result = await deliverToDesktop(desktop(PC), { title: "x", body: "y" }, outbox);
    expect(result).toMatchObject({ success: false, shouldDeactivate: false });
  });

  test("the web push subscribe and the desktop switch each turn the device's other rows off", () => {
    expect(read("src", "app", "api", "notifications", "subscribe", "route.ts")).toMatch(/\.neq\("endpoint", subscription\.endpoint\)/);
    expect(read("src", "lib", "notifications", "desktop-target.ts")).toMatch(/\.neq\("endpoint", endpoint\)/);
  });
});

test.describe("the same choices as web push", () => {
  const at = (h: string) => h;

  test("the event switches and quiet hours apply to a desktop row as to a browser", () => {
    const rows = [desktop(PC), desktop(KID_PC), web(PHONE)];
    const prefs = [
      { device_id: PC, shopping_collaborative: false },
      { device_id: KID_PC, quiet_hours_enabled: true, quiet_hours_start: "22:00", quiet_hours_end: "07:00" },
    ];
    expect(eligibleSubscriptions(rows, prefs, "shopping_collaborative", at("23:30")).map((s) => s.device_id)).toEqual([PHONE]);
    expect(eligibleSubscriptions(rows, prefs, "shopping_collaborative", at("12:00")).map((s) => s.device_id)).toEqual([KID_PC, PHONE]);
    // The PC switched only shopping off: a birthday still reaches it.
    expect(eligibleSubscriptions(rows, prefs, "birthday_reminder", at("12:00")).map((s) => s.device_id)).toEqual([PC, KID_PC, PHONE]);
  });

  test("a push for one person reaches that person's desktop app only, and never the wall screen", () => {
    const devices = [
      { id: PC, person_id: null, is_kiosk: false },
      { id: KID_PC, person_id: MIA, is_kiosk: false },
      { id: WALL, person_id: null, is_kiosk: true },
    ];
    const rows = [desktop(PC), desktop(KID_PC), desktop(WALL)];
    const children = new Set([MIA]);
    const toParents = filterAudience(rows, audienceFor(REWARD_REQUESTED, {}), devices, children);
    expect(toParents.map((s) => s.device_id)).toEqual([PC]);
    const toMia = filterAudience(rows, audienceFor(REWARD_DECIDED, { target_person_id: MIA }), devices, children);
    expect(toMia.map((s) => s.device_id)).toEqual([KID_PC]);
  });
});

test.describe("what a notification carries", () => {
  test("a click opens one of the server's own pages, never another site", () => {
    for (const ok of ["/todos", "/einkaufen", "/cameras?live=door%201", "/settings/creatures#inbox"]) {
      expect(safeDesktopPath(ok)).toBe(ok);
    }
    for (const bad of ["https://evil.example/", "//evil.example", "/\\evil.example", "javascript:alert(1)", "todos", "/a\nb", "", null, undefined]) {
      expect(safeDesktopPath(bad as string)).toBe("/");
    }
  });

  test("title and body are cut to what a system notification shows", () => {
    const row = desktopRow(desktop(PC), { title: "t".repeat(300), body: "b".repeat(2000), url: "https://x" });
    expect(Array.from(row.title)).toHaveLength(200);
    expect(row.title.endsWith("…")).toBe(true);
    expect(Array.from(row.body)).toHaveLength(1000);
    expect(row.url).toBe("/");
    expect(desktopRow(desktop(PC), { title: "" }).title).toBe("Tiedenwerk");
  });

  test("the inbox holds a request 25 seconds at most", () => {
    expect(inboxWait(null)).toBe(0);
    expect(inboxWait("abc")).toBe(0);
    expect(inboxWait("-3")).toBe(0);
    expect(inboxWait("10.7")).toBe(10);
    expect(inboxWait("600")).toBe(25);
  });
});

test.describe("the routes take the device and family from the session", () => {
  const routes = [
    ["src", "app", "api", "desktop", "notifications", "route.ts"],
    ["src", "app", "api", "desktop", "notifications", "inbox", "route.ts"],
  ];

  for (const parts of routes) {
    test(parts.slice(4).join("/"), () => {
      const source = read(...parts);
      // Every handler checks the session first.
      const handlers = source.match(/export async function (GET|PUT|DELETE)\(/g) ?? [];
      expect(handlers.length).toBeGreaterThan(0);
      expect(source.match(/const auth = await requireSession\(request\);\s*if \(!auth\.ok\) return auth\.response;/g)?.length).toBe(handlers.length);
      expect(source).toContain("const { familyId, deviceId } = auth.session;");
      // Nothing about whom it is for is read from the request.
      expect(source).not.toMatch(/request\.json\(\)/);
      expect(source).not.toMatch(/searchParams\.get\("(device|family)/i);
    });
  }

  test("the page's route never hands a notification out, so it cannot take one from the app", () => {
    const source = read("src", "app", "api", "desktop", "notifications", "route.ts");
    expect(source).not.toMatch(/\.claim\(/);
    expect(read("src", "app", "api", "desktop", "notifications", "inbox", "route.ts")).toMatch(/\.claim\(familyId, deviceId\)/);
  });

  test("the outbox is claimed through the function that checks family, device and the switch", () => {
    const source = read("src", "lib", "notifications", "desktop-outbox.ts");
    expect(source).toContain("tiedenwerk.desktop_notifications_claim(");
    expect(source).not.toMatch(/UPDATE\s+tiedenwerk\.desktop_notifications/i);
  });
});

test.describe("macOS's answer (#634)", () => {
  test("a refusal turns the switch back off; anything else leaves it as the user set it", () => {
    expect(refusedBySystem({ enabled: true, permission: "denied" })).toBe(true);
    expect(refusedBySystem({ enabled: true, permission: "unsupported" })).toBe(true);
    // Still on screen, or an error macOS didn't explain: not a refusal.
    expect(refusedBySystem({ enabled: true, permission: "pending" })).toBe(false);
    expect(refusedBySystem({ enabled: true, permission: "error" })).toBe(false);
    expect(refusedBySystem({ enabled: true, permission: "granted" })).toBe(false);
    // Windows and Linux, and app builds before the question existed.
    expect(refusedBySystem({ enabled: true, permission: null })).toBe(false);
    expect(refusedBySystem({ enabled: true })).toBe(false);
    expect(refusedBySystem({ enabled: false, permission: "denied" })).toBe(false);
  });

  test("Settings shows macOS's refusal instead of a switch that does nothing", () => {
    const page = read("src", "app", "settings", "notifications", "page.tsx");
    expect(page).toContain('desktop.systemPermission === "unsupported"');
    expect(page).toContain('t("desktopMacUnsupportedTitle")');
    expect(page).toContain('t("desktopMacDenied")');
    const hook = read("src", "hooks", "use-desktop-notifications.ts");
    // On a refusal the server's switch goes back off too.
    expect(hook).toMatch(/refusedBySystem\(state\)\) return[\s\S]*serverState\("DELETE"\)/);
  });
});
