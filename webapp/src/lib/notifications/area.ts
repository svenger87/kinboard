/**
 * The notification area's rules on the screen (RFC-026 §4, §5): which of a
 * device's notifications are unread, which deserve a banner on a wall screen
 * and when the screen may show one. Pure, so the rules are tested without a
 * browser.
 */
import type { DisplayPolicy } from "@/lib/desktop-display-policy";

export interface AreaNotification {
  id: string;
  title: string;
  body: string;
  url: string;
  tag: string | null;
  created_at: string;
  read_at: string | null;
}

/** How many a device's list reads at most: 14 days of a busy family. */
export const AREA_LIST_LIMIT = 50;

/** How old a notification may be and still get a banner when someone wakes the screen (§5.4). */
export const BANNER_MAX_AGE_MS = 60 * 60 * 1000;
/** How long a banner stays (§5.1). */
export const BANNER_SHOW_MS = 20_000;
/** How many banner ids a screen remembers, newest kept. */
export const BANNER_MEMORY = 200;

export function unreadCount(rows: readonly AreaNotification[] | undefined): number {
  return (rows ?? []).filter((r) => !r.read_at).length;
}

/**
 * What a wall screen's banner should say now, newest first: unread, younger
 * than BANNER_MAX_AGE_MS and not bannered before on this screen. Empty when
 * there is nothing to say.
 */
export function bannerCandidates(
  rows: readonly AreaNotification[] | undefined,
  shown: ReadonlySet<string>,
  now: number,
): AreaNotification[] {
  return (rows ?? [])
    .filter((r) => !r.read_at && !shown.has(r.id))
    .filter((r) => {
      const at = Date.parse(r.created_at);
      return Number.isFinite(at) && now - at < BANNER_MAX_AGE_MS && at - now < 5 * 60 * 1000;
    })
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

/** "HH:MM" of `now` in an IANA zone; null if the zone is unknown. */
export function clockIn(timeZone: string, now: Date): string | null {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
    const h = parts.find((p) => p.type === "hour")?.value;
    const m = parts.find((p) => p.type === "minute")?.value;
    return h && m ? `${h}:${m}` : null;
  } catch {
    return null;
  }
}

/**
 * Whether the screen is in its night window and its night is not "as by
 * day" (RFC-025 §7.2): display off or the dim night clock, so no banner. A
 * window that crosses midnight (22:00-06:30) is night after its start and
 * before its end. Without a policy (not loaded yet) it is not night.
 */
export function isNight(policy: Pick<DisplayPolicy, "night" | "from" | "to" | "timeZone"> | null, now: Date): boolean {
  if (!policy || policy.night === "normal") return false;
  const clock = clockIn(policy.timeZone, now);
  if (!clock || policy.from === policy.to) return false;
  if (policy.from > policy.to) return clock >= policy.from || clock < policy.to;
  return clock >= policy.from && clock < policy.to;
}

/** Whether a banner may show now on a wall screen (§5.4). */
export function bannerAllowed(state: {
  kiosk: boolean;
  onHome: boolean;
  visible: boolean;
  screensaver: boolean;
  night: boolean;
}): boolean {
  return state.kiosk && state.onHome && state.visible && !state.screensaver && !state.night;
}

/** The remembered banner ids after showing `ids`: the newest BANNER_MEMORY. */
export function rememberShown(previous: readonly string[], ids: readonly string[]): string[] {
  const next = [...previous.filter((id) => !ids.includes(id)), ...ids];
  return next.slice(-BANNER_MEMORY);
}
