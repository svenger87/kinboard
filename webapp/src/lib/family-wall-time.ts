import { zonedWallTimeToUtc } from "@/lib/integration-event-input";

/**
 * The board shows the family's time on every device (#700): an event at
 * 23:30 in Berlin is at 23:30 on Thursday on a tablet in Los Angeles too, and
 * "today" is the family's today wherever the screen is.
 *
 * The calendar screens do their day and hour arithmetic with date-fns and
 * Date's local getters, which read the device's zone. Rather than teach every
 * one of them a zone, an instant is turned into the family's *wall time* once,
 * where a screen receives it: a Date whose local fields (year … minute) are
 * the family's clock reading at that instant. Every local-day rule, every
 * `format(d, "HH:mm")` and every grid position then shows the family's time
 * unchanged. Going back -- a time typed into a dialog, the start of a range to
 * fetch -- is fromFamilyWall.
 *
 * `zone` is the family's time zone, or undefined for "this device's own"
 * (useFamilyDisplayZone: a family that has not picked one keeps exactly what
 * it had), in which case both directions are the identity.
 *
 * One limit, by construction: a wall time that does not exist in the
 * *device's* zone (the hour its clocks skip in spring) moves an hour later
 * when it becomes a local Date. That is one hour a year, on a device in
 * another zone than the family, and only for an event in that hour.
 */

const DAY_MS = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      hourCycle: "h23",
    });
    formatters.set(zone, f);
  }
  return f;
}

function instantMs(instant: Date | string | number): number {
  return instant instanceof Date ? instant.getTime() : typeof instant === "number" ? instant : Date.parse(instant);
}

/** The family's wall clock at `instant`, as a Date whose local fields read it. */
export function toFamilyWall(instant: Date | string | number, zone?: string): Date {
  const ms = instantMs(instant);
  if (!zone || Number.isNaN(ms)) return new Date(ms);
  const p: Record<string, number> = {};
  for (const part of partsFormatter(zone).formatToParts(new Date(ms))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  const millis = ((ms % 1000) + 1000) % 1000;
  return new Date(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, millis);
}

/**
 * The instant at which the family's wall clock reads `wall`'s local fields:
 * what a time typed on this screen means. A wall time the family's clocks
 * skip resolves as lib/integration-event-input's zonedWallTimeToUtc does.
 */
export function fromFamilyWall(wall: Date, zone?: string): Date {
  if (!zone || Number.isNaN(wall.getTime())) return new Date(wall.getTime());
  const day = Date.UTC(wall.getFullYear(), wall.getMonth(), wall.getDate()) / DAY_MS;
  const ms = ((wall.getHours() * 60 + wall.getMinutes()) * 60 + wall.getSeconds()) * 1000 + wall.getMilliseconds();
  return zonedWallTimeToUtc(day, ms, zone);
}

/** Now, on the family's wall clock. */
export function familyNow(zone?: string, now: number = Date.now()): Date {
  return toFamilyWall(now, zone);
}

/** A wall Date's calendar day, `YYYY-MM-DD`. */
export function wallDayKey(wall: Date): string {
  return `${wall.getFullYear()}-${String(wall.getMonth() + 1).padStart(2, "0")}-${String(wall.getDate()).padStart(2, "0")}`;
}

/** The family's day of an instant, `YYYY-MM-DD`. */
export function familyDayKeyOf(instant: Date | string | number, zone?: string): string {
  return wallDayKey(toFamilyWall(instant, zone));
}

/** The family's today, `YYYY-MM-DD`. */
export function familyTodayKey(zone?: string, now: number = Date.now()): string {
  return familyDayKeyOf(now, zone);
}

/** The family's current day, as the wall Date of its midnight (what useToday gives, as ms). */
export function familyToday(zone?: string, now: number = Date.now()): Date {
  const wall = familyNow(zone, now);
  return new Date(wall.getFullYear(), wall.getMonth(), wall.getDate());
}

/**
 * Milliseconds from `now` to the family's next midnight: when a screen's
 * "today" has to move on. At least one second.
 */
export function msUntilFamilyMidnight(zone?: string, now: number = Date.now()): number {
  const today = familyToday(zone, now);
  const next = fromFamilyWall(new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1), zone).getTime();
  return Math.max(1000, next - now);
}

/** The device's own zone, as the browser reports it. */
export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * Whether this device's clock reads differently from the family's at `now`:
 * when a screen says whose time it shows.
 */
export function deviceZoneDiffers(zone: string | undefined, now: number = Date.now()): boolean {
  if (!zone) return false;
  const wall = toFamilyWall(now, zone);
  const local = new Date(now);
  return wall.getHours() !== local.getHours() || wall.getMinutes() !== local.getMinutes() || wall.getDate() !== local.getDate();
}
