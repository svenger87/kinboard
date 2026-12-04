import type { PhotoExif } from "@/lib/photo-exif";
import { attachPlaceNames } from "@/lib/photo-place";

/**
 * An uploaded photo's facts — when and where it was taken — between the
 * database and the client. Pure, so e2e/upload-photo-place.spec.ts can
 * check what reaches the client without a server.
 *
 * The position columns are read on the server and turned into a place
 * name there; no list, response or log carries them.
 */

/** What the upload route answers with: every column but the position. */
export const FAMILY_PHOTO_PUBLIC_COLUMNS =
  "id, family_id, storage_path, thumbnail_path, mime_type, byte_size, width, height, taken_at, taken_at_utc_offset_sec, uploaded_at, created_at, updated_at";

/** What /api/photos reads: the public columns and the position it resolves. */
export const FAMILY_PHOTO_LIST_COLUMNS =
  "id, storage_path, thumbnail_path, byte_size, width, height, taken_at, taken_at_utc_offset_sec, taken_latitude, taken_longitude, uploaded_at";

export interface FamilyPhotoRow {
  id: string;
  storage_path: string;
  thumbnail_path: string | null;
  byte_size: number;
  width: number | null;
  height: number | null;
  taken_at: string | null;
  taken_at_utc_offset_sec: number | null;
  /** PostgREST sends NUMERIC as a number; a string is accepted too. */
  taken_latitude: number | string | null;
  taken_longitude: number | string | null;
  uploaded_at: string;
}

export interface ClientFamilyPhoto {
  id: string;
  url: string | null;
  thumbnailUrl: string | null;
  width: number | null;
  height: number | null;
  takenAt: string | null;
  takenAtUtcOffsetSec: number | null;
  /** "Seattle, United States" — the place, never where in it. */
  locationName: string | null;
  uploadedAt: string;
  byteSize: number;
}

/** The row's position as numbers, or null. */
export function rowPosition(row: Pick<FamilyPhotoRow, "taken_latitude" | "taken_longitude">): { lat: number; lng: number } | null {
  if (row.taken_latitude === null || row.taken_longitude === null) return null;
  const lat = Number(row.taken_latitude);
  const lng = Number(row.taken_longitude);
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

/**
 * The library as the client gets it. `names` is the place name per photo
 * id (empty when the family has photo information off); the coordinates
 * are dropped here, by building each object from named fields only.
 */
export function toClientPhotos(
  rows: FamilyPhotoRow[],
  sign: (path: string) => string,
  names: Map<string, string | null>,
): ClientFamilyPhoto[] {
  return rows.map((row) => {
    const url = sign(row.storage_path);
    return {
      id: row.id,
      url,
      // Falls back to the original when the thumbnail failed to store — a
      // heavier image beats a broken one.
      thumbnailUrl: (row.thumbnail_path ? sign(row.thumbnail_path) : null) ?? url,
      width: row.width,
      height: row.height,
      takenAt: row.taken_at,
      takenAtUtcOffsetSec: row.taken_at_utc_offset_sec ?? null,
      locationName: names.get(row.id) ?? null,
      uploadedAt: row.uploaded_at,
      byteSize: row.byte_size,
    };
  });
}

/**
 * How long the photo list waits for place names. A geocoder that is not
 * answering costs up to its connection timeouts per position; the list
 * goes out after this with the names it has, and the rest are named from
 * the cache on a later fetch.
 */
export const PLACE_NAMES_BUDGET_MS = 3_000;

/**
 * The place name per photo id, or an empty map when the family has photo
 * information switched off — then no position is sent to any geocoder at
 * all. Names are asked for in `language`, the request's negotiated locale.
 * Waits at most `budgetMs` for them (see PLACE_NAMES_BUDGET_MS).
 */
export async function placeNamesFor(
  rows: FamilyPhotoRow[],
  showPhotoInfo: boolean,
  language: () => Promise<string>,
  fetchImpl?: typeof fetch,
  budgetMs: number = PLACE_NAMES_BUDGET_MS,
): Promise<Map<string, string | null>> {
  const names = new Map<string, string | null>();
  if (!showPhotoInfo || !rows.some((row) => rowPosition(row))) return names;
  const named = await attachPlaceNames(
    rows.map((row) => ({ id: row.id, locationCoords: rowPosition(row) })),
    await language(),
    fetchImpl,
    Date.now(),
    { budgetMs },
  );
  for (const photo of named) names.set(photo.id, photo.locationName);
  return names;
}

export interface ExistingFacts {
  taken_at: string | null;
  taken_latitude: number | string | null;
}

export interface FactsToFill {
  date?: { taken_at: string; taken_at_utc_offset_sec: number | null };
  place?: { taken_latitude: number; taken_longitude: number };
}

/**
 * What a second upload of a photo the library already holds may add: the
 * date when the row has none, the place when the row has none. Nothing a
 * row already has is replaced — not even a date the old route read from
 * the wrong tag — because the row may have been right, and a household
 * never asked for its library to change under it. The offset only comes
 * with a date it belongs to: on its own it would move how an old date
 * reads.
 */
export function factsToFill(existing: ExistingFacts, facts: PhotoExif): FactsToFill {
  const fill: FactsToFill = {};
  if (existing.taken_at === null && facts.takenAt) {
    fill.date = { taken_at: facts.takenAt, taken_at_utc_offset_sec: facts.takenAtUtcOffsetSec };
  }
  if (existing.taken_latitude === null && facts.position) {
    fill.place = { taken_latitude: facts.position.lat, taken_longitude: facts.position.lng };
  }
  return fill;
}
