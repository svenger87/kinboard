import { placeNameFromPhotonFeature } from "@/lib/location-search";
import { reversePhoton } from "@/lib/photon-client";

/**
 * Turning a photo's position into the name of its place, server-side.
 *
 * The position itself never leaves this module: it is rounded to three
 * decimals first (about a street's length — a place name needs no
 * better, and a household's photos at one place then share one cached
 * answer), sent to Photon through the integration the Location field
 * already uses, and only the name comes back. A failed lookup is a
 * photo without a place name, never a failed photo list.
 */

/** How many reverse lookups run at once — the public Photon asks for reasonable use. */
const CONCURRENCY = 4;

/** The cache-and-lookup key for a position: the position at three decimals. */
function placeKey(lat: number, lng: number): string {
  return `${Math.round(lat * 1000) / 1000},${Math.round(lng * 1000) / 1000}`;
}

/** The place name for one position, or null when Photon has none or cannot be asked. */
export async function placeNameForPosition(
  lat: number,
  lng: number,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const [rlat, rlng] = placeKey(lat, lng).split(",").map(Number);
  try {
    const features = await reversePhoton(rlat, rlng, fetchImpl);
    for (const feature of features) {
      const name = placeNameFromPhotonFeature(feature);
      if (name) return name;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The same photos with a place name resolved for each that carries a
 * position. Positions are deduplicated before any lookup, so an album
 * of one holiday costs a handful of requests, not one per photo.
 */
export async function attachPlaceNames<T extends { locationCoords?: { lat: number; lng: number } | null }>(
  photos: T[],
  fetchImpl: typeof fetch = fetch,
): Promise<(T & { locationName: string | null })[]> {
  const keys = new Map<string, { lat: number; lng: number }>();
  for (const photo of photos) {
    const coords = photo.locationCoords;
    if (!coords) continue;
    const key = placeKey(coords.lat, coords.lng);
    if (!keys.has(key)) keys.set(key, coords);
  }

  const names = new Map<string, string | null>();
  const entries = [...keys.entries()];
  let next = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, entries.length) }, async () => {
    while (next < entries.length) {
      const [key, coords] = entries[next++];
      names.set(key, await placeNameForPosition(coords.lat, coords.lng, fetchImpl));
    }
  });
  await Promise.all(workers);

  return photos.map((photo) => ({
    ...photo,
    locationName: photo.locationCoords ? (names.get(placeKey(photo.locationCoords.lat, photo.locationCoords.lng)) ?? null) : null,
  }));
}
