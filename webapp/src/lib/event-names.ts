/**
 * The names of the Integration API's events (GET /api/integration/v1/events).
 *
 * Every event type is `tiedenwerk_<what>` now; before the rename it was
 * `kinboard_<what>`. Consumers that exist (Home Assistant integration 1.x,
 * openHAB rules, people's own scripts) match the old names, and an update of
 * this server must not silently stop their automations. So until 2.0:
 *
 * - the feed sends the old names unless the consumer asks for the new ones
 *   with `?names=tiedenwerk` (the Home Assistant integration from 2.0.0
 *   accepts both and may ask); at 2.0 the new names become the default and
 *   the old ones go;
 * - the database keeps storing the old names. The triggers that write most
 *   events live in applied migrations (053, 082), and a rollback starts the
 *   older webapp on the same rows: it serves them as stored, so stored rows
 *   must stay in the names its consumers know. The app writes the same name
 *   the triggers do (lib/attention/runner.ts), and reads either.
 */
export const EVENT_PREFIX = "tiedenwerk_";
/** until 2.0: the stored name, and what a consumer gets by default. */
export const LEGACY_EVENT_PREFIX = "kinboard_";

export type EventNames = "tiedenwerk" | "kinboard";

/** `tiedenwerk_x` or `kinboard_x` → `x`; anything else as it is. */
function bare(type: string): string {
  if (type.startsWith(EVENT_PREFIX)) return type.slice(EVENT_PREFIX.length);
  if (type.startsWith(LEGACY_EVENT_PREFIX)) return type.slice(LEGACY_EVENT_PREFIX.length);
  return type;
}

/** The name a stored (or new) event type is sent under, for a consumer that asked for `names`. */
export function eventTypeFor(type: string, names: EventNames): string {
  const rest = bare(type);
  if (rest === type) return type;
  return (names === "tiedenwerk" ? EVENT_PREFIX : LEGACY_EVENT_PREFIX) + rest;
}

/** The name an event type is stored under in public.domain_events (until 2.0: the old one). */
export function storedEventType(type: string): string {
  return eventTypeFor(type, "kinboard");
}

/** `?names=`: absent → the old names (until 2.0); `tiedenwerk` or `kinboard`; anything else is refused. */
export function parseEventNames(raw: string | null): { ok: true; value: EventNames } | { ok: false } {
  if (raw === null || raw === "" || raw === "kinboard") return { ok: true, value: "kinboard" };
  if (raw === "tiedenwerk") return { ok: true, value: "tiedenwerk" };
  return { ok: false };
}
