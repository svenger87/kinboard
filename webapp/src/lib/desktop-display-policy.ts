/**
 * A wall screen's display rules (RFC-025 §7.2): when its display sleeps at
 * night and by day. They live on the server, per device, in
 * `devices.display_policy` (migrations/099_device_display_policy.sql), set
 * under Settings -> Devices; the webapp hands them to the desktop app
 * (`displayPolicy`), which switches the display natively.
 *
 * Stored is only what the family chose; every field left out (or the whole
 * column NULL) follows the defaults, so a family that changes its bedtime or
 * switches the screensaver's night on later changes every screen that kept
 * the default:
 *
 *   night        the night clock when the family switched the screensaver's
 *                night on (Settings -> Screensaver), otherwise display off
 *   from / to    the family's bedtime (Settings -> Creatures; RFC-021, the
 *                same clock as the children's)
 *   dayOffAfter  30 s without presence when the device's presence sensor is
 *                on; without one always on
 */
import { formatClock, parseClock, type Bedtime } from "@/lib/creature-mood";

export type NightMode = "off" | "clock" | "normal";

/** What the desktop app receives (desktop/README.md, "The contract between webapp and app"). */
export interface DisplayPolicy {
  /** off: the display sleeps; clock: stays on with the dim night clock; normal: as by day. */
  night: NightMode;
  /** The night's window, "HH:MM", local to timeZone. */
  from: string;
  to: string;
  /** IANA, the family's. */
  timeZone: string;
  /** Seconds without presence before the display sleeps by day; null = always on by day. */
  dayOffAfter: number | null;
}

/** What `devices.display_policy` holds; every field optional. */
export interface StoredDisplayPolicy {
  night?: NightMode;
  /** Both or neither: neither is the family's bedtime. */
  from?: string;
  to?: string;
  /** null: always on by day, even with a presence sensor. */
  dayOffAfter?: number | null;
}

export const NIGHT_MODES: readonly NightMode[] = ["off", "clock", "normal"];
/** The default delay with a presence sensor: today's behaviour of the Pi script. */
export const DEFAULT_DAY_OFF_AFTER = 30;
export const MIN_DAY_OFF_AFTER = 5;
export const MAX_DAY_OFF_AFTER = 3600;
/** The delays Settings offers. */
export const DAY_OFF_AFTER_CHOICES = [15, 30, 60, 120, 300, 600, 1800] as const;

const KEYS = new Set(["night", "from", "to", "dayOffAfter"]);

const validDelay = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= MIN_DAY_OFF_AFTER && v <= MAX_DAY_OFF_AFTER;

/**
 * The body PUT /api/devices/[id]/display accepts: an object of the fields
 * above, nothing else, or null (back to the defaults). Times as "HH:MM" and
 * both or neither. Strict, so a bad write is a 400 rather than a row the
 * screens quietly ignore.
 */
export function parseDisplayPolicyInput(
  value: unknown,
): { ok: true; policy: StoredDisplayPolicy | null } | { ok: false; error: string } {
  if (value === null) return { ok: true, policy: null };
  if (typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "display_policy must be an object or null" };
  const v = value as Record<string, unknown>;
  const unknown = Object.keys(v).find((k) => !KEYS.has(k));
  if (unknown) return { ok: false, error: `unknown field: ${unknown}` };
  const policy: StoredDisplayPolicy = {};
  if ("night" in v) {
    if (!NIGHT_MODES.includes(v.night as NightMode)) return { ok: false, error: "night must be off, clock or normal" };
    policy.night = v.night as NightMode;
  }
  if ("from" in v || "to" in v) {
    const from = parseClock(v.from);
    const to = parseClock(v.to);
    if (from === null || to === null) return { ok: false, error: "from and to must both be HH:MM" };
    policy.from = formatClock(from);
    policy.to = formatClock(to);
  }
  if ("dayOffAfter" in v) {
    if (v.dayOffAfter !== null && !validDelay(v.dayOffAfter)) {
      return { ok: false, error: `dayOffAfter must be null or whole seconds from ${MIN_DAY_OFF_AFTER} to ${MAX_DAY_OFF_AFTER}` };
    }
    policy.dayOffAfter = v.dayOffAfter as number | null;
  }
  return { ok: true, policy };
}

/**
 * What a screen makes of the stored column: the valid fields, the rest
 * dropped (so it falls back to the default) instead of failing the whole
 * policy. The server only writes valid ones; this is for a hand-edited row.
 */
export function readStoredDisplayPolicy(value: unknown): StoredDisplayPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const v = value as Record<string, unknown>;
  const out: StoredDisplayPolicy = {};
  if (NIGHT_MODES.includes(v.night as NightMode)) out.night = v.night as NightMode;
  const from = parseClock(v.from);
  const to = parseClock(v.to);
  if (from !== null && to !== null) {
    out.from = formatClock(from);
    out.to = formatClock(to);
  }
  if (v.dayOffAfter === null || validDelay(v.dayOffAfter)) out.dayOffAfter = v.dayOffAfter as number | null;
  return out;
}

export interface DisplayPolicyInputs {
  /** devices.display_policy as read (anything; NULL is the defaults). */
  stored: unknown;
  /** The family's screensaver night switch (Settings -> Screensaver). */
  screensaverNight: boolean | undefined;
  /** The family's bedtime (Settings -> Creatures). */
  bedtime: Bedtime;
  /** The family's time zone. */
  timeZone: string;
  /** devices.has_presence_sensor. */
  hasPresenceSensor: boolean | null | undefined;
}

/** The policy the app is sent: the stored choices over the defaults. */
export function displayPolicyFor(inputs: DisplayPolicyInputs): DisplayPolicy {
  const stored = readStoredDisplayPolicy(inputs.stored);
  const ownTimes = stored.from !== undefined && stored.to !== undefined;
  // Without a sensor there is nothing to time out on: always on by day,
  // whatever was stored while it had one (§7.2).
  const dayOffAfter = !inputs.hasPresenceSensor
    ? null
    : stored.dayOffAfter !== undefined
      ? stored.dayOffAfter
      : DEFAULT_DAY_OFF_AFTER;
  return {
    night: stored.night ?? (inputs.screensaverNight === true ? "clock" : "off"),
    from: ownTimes ? stored.from! : formatClock(inputs.bedtime.sleep),
    to: ownTimes ? stored.to! : formatClock(inputs.bedtime.wake),
    timeZone: inputs.timeZone,
    dayOffAfter,
  };
}

/** Same policy, field for field: the provider sends only on a change. */
export function samePolicy(a: DisplayPolicy | null, b: DisplayPolicy | null): boolean {
  if (!a || !b) return a === b;
  return a.night === b.night && a.from === b.from && a.to === b.to && a.timeZone === b.timeZone && a.dayOffAfter === b.dayOffAfter;
}
