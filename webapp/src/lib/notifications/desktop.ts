/**
 * Notifications in the desktop app (RFC-025 §14, migration 101).
 *
 * The app's web view has no Push API. A device that turns notifications on
 * in the app gets a row in push_subscriptions like a browser, with the
 * endpoint `tiedenwerk-desktop:<device id>` and no keys, so every sender picks
 * it exactly as it picks a browser: the family, the person a push is for, the
 * device's switch for the kind of push and its quiet hours. Where a browser's
 * row goes to a push service, this one goes to the outbox
 * (desktop-outbox.ts), which the app empties with its own device session.
 *
 * Pure: the rules, without a database, so they can be tested alone.
 */

export const DESKTOP_ENDPOINT_PREFIX = "tiedenwerk-desktop:";

/** The push_subscriptions endpoint of a device's desktop row. */
export function desktopEndpoint(deviceId: string): string {
  return `${DESKTOP_ENDPOINT_PREFIX}${deviceId}`;
}

/** Whether a push_subscriptions row is a desktop app's, not a browser's. */
export function isDesktopTarget(sub: { endpoint?: string | null }): boolean {
  return typeof sub.endpoint === "string" && sub.endpoint.startsWith(DESKTOP_ENDPOINT_PREFIX);
}

/**
 * At most one delivery per device. A device with a desktop row gets the push
 * there and nowhere else: a web push row left beside it (a browser profile
 * that once had the same device) would show the same notification twice on
 * one computer. Turning either on switches the other off already
 * (api/notifications/subscribe, api/desktop/notifications); this holds the
 * rule for every sender even if both are on.
 */
export function oneTargetPerDevice<S extends { device_id: string; endpoint?: string | null }>(subs: readonly S[]): S[] {
  const desktopDevices = new Set(subs.filter(isDesktopTarget).map((s) => s.device_id));
  const seenDesktop = new Set<string>();
  return subs.filter((s) => {
    if (isDesktopTarget(s)) {
      if (seenDesktop.has(s.device_id)) return false;
      seenDesktop.add(s.device_id);
      return true;
    }
    return !desktopDevices.has(s.device_id);
  });
}

/**
 * The path a click opens: one of the server's own pages, never another site.
 * Pushes carry paths ("/todos", "/cameras?live=…"); anything else -- an
 * absolute URL, a protocol-relative "//host", a backslash some engines read
 * as a slash, a control character -- opens Home instead.
 */
export function safeDesktopPath(url: string | null | undefined): string {
  if (typeof url !== "string" || url.length === 0 || url.length > 2000) return "/";
  if (!url.startsWith("/") || url.startsWith("//") || url.includes("\\")) return "/";
  if (/[\u0000-\u001f\u007f]/.test(url)) return "/";
  return url;
}

/** What the outbox keeps of a push, cut to sizes a system notification shows. */
export interface DesktopNotificationRow {
  family_id: string;
  device_id: string;
  title: string;
  body: string;
  url: string;
  tag: string | null;
}

const TITLE_MAX = 200;
const BODY_MAX = 1000;

function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

export function desktopRow(
  sub: { family_id: string; device_id: string },
  payload: { title: string; body?: string | null; url?: string | null; tag?: string | null },
): DesktopNotificationRow {
  return {
    family_id: sub.family_id,
    device_id: sub.device_id,
    title: cut(payload.title || "Tiedenwerk", TITLE_MAX),
    body: cut(payload.body ?? "", BODY_MAX),
    url: safeDesktopPath(payload.url),
    tag: payload.tag ? cut(payload.tag, 200) : null,
  };
}

/** How long a waiting notification is handed out, as a push service keeps a push (push-sender.ts: TTL). */
export const DESKTOP_MAX_AGE_SECONDS = 60 * 60;

/** How long the inbox holds a request open at most, under any proxy's idle timeout. */
export const INBOX_MAX_WAIT_SECONDS = 25;

/** The `wait` query parameter, in whole seconds, within 0..INBOX_MAX_WAIT_SECONDS. */
export function inboxWait(raw: string | null): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), INBOX_MAX_WAIT_SECONDS);
}
