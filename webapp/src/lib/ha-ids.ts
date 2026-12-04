/**
 * What the Home Assistant routes accept from a request before it becomes part
 * of a URL on the household's Home Assistant.
 *
 * Those requests carry the family's long-lived token, and only the host is
 * fixed (it comes from PIN-protected settings). A value that is put into the
 * path has to stay one segment of the endpoint the route is for: "..", a
 * slash or an encoded slash would reach another endpoint with the same token.
 * These are the shapes Home Assistant itself uses, so nothing a screen sends
 * is refused.
 */

/** A domain or a service name: `light`, `turn_on`, `media_player`. */
const IDENTIFIER = /^[a-z0-9_]+$/;

/** An entity id, `domain.object_id` — the same pattern the camera route uses. */
const ENTITY_ID = /^[a-z0-9_]+\.[a-z0-9_]+$/;

/**
 * An ISO 8601 date or date-time as the screens send it (`toISOString()`):
 * digits, `T`, `:`, `.`, a zone. Never a dot segment.
 */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;

export function isHaIdentifier(value: unknown): value is string {
  return typeof value === "string" && IDENTIFIER.test(value);
}

export function isEntityId(value: unknown): value is string {
  return typeof value === "string" && ENTITY_ID.test(value);
}

/** One entity id, or a non-empty list of them. */
export function isEntityIdList(value: unknown): value is string | string[] {
  if (Array.isArray(value)) return value.length > 0 && value.every(isEntityId);
  return isEntityId(value);
}

export function isHaTimestamp(value: unknown): value is string {
  return typeof value === "string" && ISO_TIME.test(value) && !Number.isNaN(Date.parse(value));
}
