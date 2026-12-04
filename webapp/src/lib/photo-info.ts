/**
 * The screensaver's photo-information line: when a photo was taken, where,
 * and what its caption says — the facts a photo frame prints under a
 * picture. Everything here is pure: the screensaver's data hook turns the
 * current photo into a date with the first function, and the component
 * turns the facts into the printed line with the second.
 */

/**
 * The day a photo was taken, as a number — "2025/03/14" — written the
 * same in every language, so no screen needs the weekday or the month's
 * name to say it.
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
): string | null {
  if (!takenAt) return null;
  const ms = Date.parse(takenAt);
  if (!Number.isFinite(ms)) return null;
  const shifted = typeof utcOffsetSec === "number" && Number.isFinite(utcOffsetSec);
  const day = shifted ? new Date(ms + utcOffsetSec * 1000) : new Date(ms);
  const year = shifted ? day.getUTCFullYear() : day.getFullYear();
  const month = (shifted ? day.getUTCMonth() : day.getMonth()) + 1;
  const date = shifted ? day.getUTCDate() : day.getDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${year}/${pad(month)}/${pad(date)}`;
}

/** How the line's sentence is worded, in the screen's language. */
export interface PhotoInfoTemplates {
  /** "Photo taken on {date} in {place}". */
  withPlace: (date: string, place: string) => string;
  /** "Photo taken on {date}". */
  withoutPlace: (date: string) => string;
}

/**
 * The printed line, as the segments the component joins: the sentence
 * first, the photo's own caption after it.
 *
 * The sentence needs its day — "Photo taken on 2025/03/14 in Paris,
 * France" — so a place with no day to hang on stands as a segment of
 * its own, and a photo with neither gets no sentence. A photo with
 * nothing to say gets an empty list, and the screensaver shows no line
 * for it.
 */
export function composePhotoInfoLine(
  input: {
    dateLabel?: string | null;
    location?: string | null;
    description?: string | null;
  },
  templates: PhotoInfoTemplates,
): string[] {
  const clean = (s: string | null | undefined) => (typeof s === "string" ? s.trim() : "");
  const date = clean(input.dateLabel);
  const place = clean(input.location);
  const caption = clean(input.description);
  const segments: string[] = [];
  if (date && place) segments.push(templates.withPlace(date, place));
  else if (date) segments.push(templates.withoutPlace(date));
  else if (place) segments.push(place);
  if (caption) segments.push(caption);
  return segments;
}

/**
 * An Immich photo's taken-at, for photoTakenDateLabel. Immich's
 * `localDateTime` is the camera's clock reading written as if it were UTC
 * ("2025-03-14T23:30:00.000Z" for 23:30 there), so it is read at offset 0,
 * as an upload without an EXIF offset is. Read in the wall's zone, a photo
 * taken late in the evening said the next day east of UTC and one taken
 * after midnight the day before west of it.
 */
export function immichTakenAt(localDateTime: string | null | undefined): { takenAt: string | null | undefined; takenAtUtcOffsetSec: number } {
  return { takenAt: localDateTime, takenAtUtcOffsetSec: 0 };
}
