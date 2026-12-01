import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { desktopEndpoint } from "../src/lib/notifications/desktop";
import { inboxRows, recordSent, retentionCutoff, type InboxRow, type NotificationInbox } from "../src/lib/notifications/inbox";
import { sendPushToMultiple, type DatabaseSubscription } from "../src/lib/push-sender";
import type { DesktopOutbox } from "../src/lib/notifications/desktop-outbox";
import {
  BANNER_MAX_AGE_MS, bannerAllowed, bannerCandidates, isNight, rememberShown, unreadCount, type AreaNotification,
} from "../src/lib/notifications/area";
import { DEFAULT_WIDGET_VISIBILITY } from "../src/types/widgets";
import { HOME_WIDGETS } from "../src/lib/layouts/widgets";

/**
 * The notification area (RFC-026): what is recorded when the pipeline sends
 * (one row per device, whether delivery works or not, never in delivery's
 * way), and the wall screen's rules for a banner (unread, under an hour,
 * once; never asleep, at night or off Home). The table's security is
 * notification-area-db.spec.ts and notification-area-live.spec.ts.
 */

const FAMILY = "11111111-1111-4111-8111-111111111111";
const PHONE = "dddddddd-dddd-4ddd-8ddd-000000000001";
const PC = "dddddddd-dddd-4ddd-8ddd-000000000002";
const WALL = "dddddddd-dddd-4ddd-8ddd-000000000003";

const web = (device: string, n = 1): DatabaseSubscription => ({
  id: `web-${device}-${n}`, device_id: device, family_id: FAMILY,
  endpoint: `https://push.example/${device}/${n}`, p256dh_key: "k", auth_key: "a", is_active: true,
});
const desktop = (device: string): DatabaseSubscription => ({
  id: `desktop-${device}`, device_id: device, family_id: FAMILY,
  endpoint: desktopEndpoint(device), p256dh_key: "", auth_key: "", is_active: true,
});

function fakeInbox(fail = false) {
  const recorded: InboxRow[] = [];
  const inbox: NotificationInbox = {
    async record(rows) {
      if (fail) throw new Error("database down");
      recorded.push(...rows);
    },
    async sweep() {},
  };
  return { inbox, recorded };
}

const outbox: DesktopOutbox = {
  async enqueue() {}, async claim() { return []; }, async discard() {}, async sweep() {}, async waitFor() {},
};

const read = (...parts: string[]) => readFileSync(join(__dirname, "..", ...parts), "utf8");

test.describe("what is recorded", () => {
  test("one row per device a notification goes to, web push and desktop alike, delivered or not", async () => {
    const { inbox, recorded } = fakeInbox();
    // No VAPID keys in this process: every browser row fails. Still recorded:
    // a missed notification is what the area is for.
    const result = await sendPushToMultiple(
      [web(PHONE, 1), web(PHONE, 2), web(PC), desktop(PC), desktop(WALL)],
      { title: "Milk", body: "added", url: "/shopping", tag: "shopping-update" },
      outbox,
      inbox,
    );
    expect(recorded.map((r) => r.device_id).sort()).toEqual([PC, PHONE, WALL].sort());
    expect(recorded.find((r) => r.device_id === PHONE)).toEqual({
      family_id: FAMILY, device_id: PHONE, title: "Milk", body: "added", url: "/shopping", tag: "shopping-update",
    });
    expect(result.failed).toBeGreaterThan(0);
  });

  test("a record that fails never stops the delivery", async () => {
    const { inbox } = fakeInbox(true);
    const queued: string[] = [];
    const result = await sendPushToMultiple([desktop(PC)], { title: "x", body: "y" }, {
      ...outbox, async enqueue(rows) { queued.push(...rows.map((r) => r.device_id)); },
    }, inbox);
    expect(queued).toEqual([PC]);
    expect(result.sent).toBe(1);
    await expect(recordSent([desktop(PC)], { title: "x" }, inbox)).resolves.toBeUndefined();
  });

  test("cut to the table's sizes, and only a path on the server", () => {
    const [row] = inboxRows([desktop(PC)], { title: "t".repeat(300), body: "b".repeat(2000), url: "https://evil.example/", tag: null });
    expect(Array.from(row.title)).toHaveLength(200);
    expect(Array.from(row.body)).toHaveLength(1000);
    expect(row.url).toBe("/");
    expect(inboxRows([desktop(PC)], { title: "", url: "//evil.example" })[0]).toMatchObject({ title: "Tiedenwerk", url: "/" });
  });

  test("kept 14 days, swept by the processor that already sweeps", () => {
    const now = new Date("2026-12-15T12:00:00Z");
    expect(retentionCutoff(now).toISOString()).toBe("2026-12-01T12:00:00.000Z");
    expect(read("src", "app", "api", "cron", "process-notifications", "route.ts")).toMatch(/databaseInbox\(\(\) => supabase\)\s*\.sweep\(retentionCutoff/);
  });

  test("every sender goes through the one that records; a test push is not news", () => {
    const sender = read("src", "lib", "push-sender.ts");
    expect(sender).toMatch(/recordSent\(targets, payload, inbox\)/);
    // The single-device path (Settings' "Send test") is not recorded.
    const single = sender.slice(sender.indexOf("export async function sendPushNotification"), sender.indexOf("export async function sendPushToMultiple"));
    expect(single).not.toContain("recordSent");
  });
});

const at = (minutesAgo: number, now: number) => new Date(now - minutesAgo * 60_000).toISOString();
const n = (id: string, minutesAgo: number, now: number, read = false): AreaNotification => ({
  id, title: id, body: "", url: "/", tag: null, created_at: at(minutesAgo, now), read_at: read ? at(0, now) : null,
});

test.describe("a wall screen's banner", () => {
  const now = Date.parse("2026-12-01T15:00:00Z");

  test("unread, under an hour old, not bannered before; newest first", () => {
    const rows = [n("old", 61, now), n("read", 1, now, true), n("shown", 2, now), n("a", 5, now), n("b", 1, now)];
    expect(bannerCandidates(rows, new Set(["shown"]), now).map((r) => r.id)).toEqual(["b", "a"]);
    expect(BANNER_MAX_AGE_MS).toBe(60 * 60 * 1000);
    expect(unreadCount(rows)).toBe(4);
  });

  test("only on a wall screen, on Home, visible, without the screensaver, not at night", () => {
    const awake = { kiosk: true, onHome: true, visible: true, screensaver: false, night: false };
    expect(bannerAllowed(awake)).toBe(true);
    expect(bannerAllowed({ ...awake, kiosk: false })).toBe(false);
    expect(bannerAllowed({ ...awake, onHome: false })).toBe(false);
    expect(bannerAllowed({ ...awake, visible: false })).toBe(false);
    expect(bannerAllowed({ ...awake, screensaver: true })).toBe(false);
    expect(bannerAllowed({ ...awake, night: true })).toBe(false);
  });

  test("the night window follows the screen's display rules, in the family's time zone", () => {
    const policy = { night: "off" as const, from: "21:30", to: "06:30", timeZone: "Europe/Berlin" };
    // 15:00 UTC is 16:00 in Berlin; 21:00 UTC is 22:00.
    expect(isNight(policy, new Date("2026-12-01T15:00:00Z"))).toBe(false);
    expect(isNight(policy, new Date("2026-12-01T21:00:00Z"))).toBe(true);
    expect(isNight(policy, new Date("2026-12-02T05:00:00Z"))).toBe(true);
    expect(isNight(policy, new Date("2026-12-02T05:31:00Z"))).toBe(false);
    expect(isNight({ ...policy, night: "clock" }, new Date("2026-12-01T21:00:00Z"))).toBe(true);
    // "As by day": the screen stays on as by day, so the banner may show.
    expect(isNight({ ...policy, night: "normal" }, new Date("2026-12-01T21:00:00Z"))).toBe(false);
    expect(isNight(null, new Date())).toBe(false);
  });

  test("remembers what it bannered, the newest 200", () => {
    const many = Array.from({ length: 250 }, (_, i) => `id-${i}`);
    const kept = rememberShown([], many);
    expect(kept).toHaveLength(200);
    expect(kept.at(-1)).toBe("id-249");
    expect(rememberShown(["a", "b"], ["a"])).toEqual(["b", "a"]);
  });
});

test.describe("where it shows", () => {
  test("the bell is in both navigation bars and steps aside on a wall screen", () => {
    expect(read("src", "components", "mobile-nav.tsx")).toContain('<NotificationBell variant="tab" />');
    expect(read("src", "components", "desktop-nav.tsx")).toContain('<NotificationBell variant="icon" />');
    expect(read("src", "components", "notifications", "notification-bell.tsx")).toMatch(/if \(wall\) return null;/);
  });

  test("the banner is in the designed Home's notices strip and today's Home, nowhere over a layout", () => {
    expect(read("src", "components", "layouts", "home-notices-strip.tsx")).toContain("<NotificationArrivalBanner />");
    expect(read("src", "app", "page.tsx")).toContain("<NotificationArrivalBanner />");
  });

  test("the widget is opt-in on today's Home and placeable in a layout", () => {
    expect(DEFAULT_WIDGET_VISIBILITY.notifications).toBe(false);
    expect(HOME_WIDGETS.notifications.kind).toBe("list");
    expect(read("src", "components", "layouts", "home-widgets", "notifications.tsx")).not.toMatch(/useMarkNotificationsRead\(\)[\s\S]*mutate\(null\)/);
  });

  test("written in every language", () => {
    const en = JSON.parse(read("messages", "en.json")).notificationArea as Record<string, string>;
    for (const lang of ["de", "fr", "zh"]) {
      const other = JSON.parse(read("messages", `${lang}.json`)).notificationArea as Record<string, string>;
      expect(Object.keys(other).sort(), lang).toEqual(Object.keys(en).sort());
      for (const [k, v] of Object.entries(en)) {
        const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
        expect(vars(other[k]), `${lang}.${k}`).toEqual(vars(v));
      }
    }
  });
});
