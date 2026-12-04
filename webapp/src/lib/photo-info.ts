import { formatDay } from "@/lib/format-day";

/**
 * The screensaver's photo-information line: when a photo was taken, where,
 * and what its caption says — the facts a photo frame prints under a
 * picture. Everything here is pure: the screensaver's data hook turns the
 * current photo into a date label with the first function, and the
 * component joins whatever segments exist with the second.
 */

/**
 * The day a photo was taken, written in full in the family's language
 * ("Friday, December 25, 2026").
 *
 * A photo belongs to where it was taken, not to where the wall is: when
 * the source knows the place's own UTC offset (iCloud carries it beside
 * the timestamp), the instant is shifted by that offset and read as UTC,
 * so a photo taken in Kyoto on the 14th says the 14th on a Seattle wall
 * too. Without an offset the day is the wall's own, which is all the
 * other sources can offer.
 */
export function photoTakenDateLabel(
  takenAt: string | null | undefined,
  utcOffsetSec: number | null | undefined,
  intlLocale: string,
): string | null {
  if (!takenAt) return null;
  const ms = Date.parse(takenAt);
  if (!Number.isFinite(ms)) return null;
  if (typeof utcOffsetSec === "number" && Number.isFinite(utcOffsetSec)) {
    return formatDay(new Date(ms + utcOffsetSec * 1000), intlLocale, "fullDate", "UTC");
  }
  return formatDay(new Date(ms), intlLocale, "fullDate");
}

/**
 * The line's segments in order — date, place, caption — with the empty
 * ones left out. A photo with nothing to say gets an empty list, and the
 * screensaver shows no line for it.
 */
export function photoInfoSegments(input: {
  dateLabel?: string | null;
  location?: string | null;
  description?: string | null;
}): string[] {
  return [input.dateLabel, input.location, input.description]
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .filter((s) => s.length > 0);
}
