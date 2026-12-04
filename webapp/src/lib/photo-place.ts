import {
  composePlaceLabel,
  placePartsFromNominatimAddress,
  placePartsFromPhotonFeature,
} from "@/lib/location-search";
import { reverseNominatim } from "@/lib/nominatim-client";
import { reversePhoton } from "@/lib/photon-client";

/**
 * Turning photo positions into place names, on the server.
 *
 * A photo's coordinates are the family's own business: they are rounded
 * to three decimals here (about a street's length), resolved to a place
 * — town and country, "Paris, France" — and never passed on: what leaves
 * this module is the name alone. Nothing is logged and nothing is
 * stored; the name rides along in the photo list's response and is
 * forgotten with it.
 *
 * Photon answers first, as it does for the Location field's searches.
 * When it cannot — a network that never reaches it, an answer with no
 * name in it — OpenStreetMap's Nominatim is asked instead, through its
 * own client, which caches and paces itself to that service's usage
 * policy. A name from either reads the same.
 *
 * The name is asked for in the language the asking screen is reading
 * (the route hands over its negotiated locale): left to themselves
 * the geocoders answer in the place's own language, and a name is only
 * worth printing in a language — and a script — the board can show.
 * English stands behind the board's language in both requests.
 * Outcomes are remembered per language as well as per place, so two
 * boards reading differently never share a name.
 *
 * Outcomes are remembered in memory: a name for a day (the geocoder
 * clients' own cache lifetime), a failure for half an hour. The second
 * matters on a board whose network cannot reach a geocoder at all —
 * without it, every photo-list fetch would wait out the connection
 * timeouts again before it could answer.
 */

/** How far a position is rounded before it is looked up or shared. */
const POSITION_DECIMALS = 3;

/** A resolved name is kept for a day; a failed lookup retried in 30 min. */
const NAME_TTL_MS = 24 * 60 * 60 * 1000;
const FAILURE_TTL_MS = 30 * 60 * 1000;

/** The most positions one photo list may resolve. */
const MAX_POSITIONS = 200;

type CoordPhoto = { locationCoords?: { lat: number; lng: number } | null };

const outcomeCache = new Map<string, { name: string | null; expiresAt: number }>();
/** Lookups under way, so a second photo list asking meanwhile joins them. */
const pendingLookups = new Map<string, Promise<string | null>>();

/** Test hook: forget every remembered outcome. */
export function clearPhotoPlaceCache(): void {
  outcomeCache.clear();
  pendingLookups.clear();
}

function positionKey(lat: number, lng: number): string {
  const f = 10 ** POSITION_DECIMALS;
  return `${Math.round(lat * f) / f},${Math.round(lng * f) / f}`;
}

/** The place name for one position, in the language asked for, or null. */
export async function placeNameForPosition(
  lat: number,
  lng: number,
  language: string,
  fetchImpl?: typeof fetch,
  now: number = Date.now(),
): Promise<string | null> {
  const key = `${language}|${positionKey(lat, lng)}`;
  const cached = outcomeCache.get(key);
  if (cached && cached.expiresAt > now) return cached.name;
  const pending = pendingLookups.get(key);
  if (pending) return pending;
  const lookup: Promise<string | null> = lookUpPlaceName(key, lat, lng, language, fetchImpl, now).finally(() => {
    if (pendingLookups.get(key) === lookup) pendingLookups.delete(key);
  });
  pendingLookups.set(key, lookup);
  return lookup;
}

async function lookUpPlaceName(
  key: string,
  lat: number,
  lng: number,
  language: string,
  fetchImpl: typeof fetch | undefined,
  now: number,
): Promise<string | null> {
  const [rlat, rlng] = positionKey(lat, lng).split(",").map(Number);
  let name: string | null = null;
  try {
    const features = await reversePhoton(rlat, rlng, language, fetchImpl);
    for (const feature of features) {
      name = composePlaceLabel(placePartsFromPhotonFeature(feature));
      if (name) break;
    }
  } catch {
    name = null;
  }
  if (!name) {
    // Photon could not name the place — unreachable from this network,
    // or an answer with no name in it. Nominatim is asked instead; its
    // address parts are picked over the same way, so the name reads the
    // same whichever service gave it.
    try {
      const address = await reverseNominatim(rlat, rlng, language, fetchImpl);
      if (address) name = composePlaceLabel(placePartsFromNominatimAddress(address));
    } catch {
      name = null;
    }
  }
  outcomeCache.set(key, { name, expiresAt: now + (name ? NAME_TTL_MS : FAILURE_TTL_MS) });
  return name;
}

/**
 * The same photos, each with `locationName` filled in — the place its
 * position resolves to, or null for a photo without a position or a
 * name. Positions are de-duplicated before lookup, and lookups run a
 * few at a time so a large album does not stampede the geocoder.
 *
 * With `budgetMs`, the answer does not wait longer than that: what is
 * named by then is returned and the rest is null. The lookups still
 * under way carry on and land in the cache, so the next list names
 * them. Without a budget, a first list after a restart on a network
 * where the geocoders never answer waited out every connection timeout
 * in turn — up to 200 positions, four at a time, many minutes.
 */
export async function attachPlaceNames<T extends CoordPhoto>(
  photos: T[],
  language: string,
  fetchImpl?: typeof fetch,
  now: number = Date.now(),
  options: { budgetMs?: number } = {},
): Promise<(T & { locationName: string | null })[]> {
  const keys = new Map<string, { lat: number; lng: number }>();
  for (const photo of photos) {
    if (!photo.locationCoords) continue;
    const key = positionKey(photo.locationCoords.lat, photo.locationCoords.lng);
    if (!keys.has(key) && keys.size < MAX_POSITIONS) {
      keys.set(key, { lat: photo.locationCoords.lat, lng: photo.locationCoords.lng });
    }
  }
  const names = new Map<string, string | null>();
  const entries = [...keys.entries()];
  const CONCURRENCY = 4;
  const work = (async () => {
    for (let i = 0; i < entries.length; i += CONCURRENCY) {
      await Promise.all(
        entries.slice(i, i + CONCURRENCY).map(async ([key, pos]) => {
          names.set(key, await placeNameForPosition(pos.lat, pos.lng, language, fetchImpl, now));
        }),
      );
    }
  })();
  if (options.budgetMs === undefined) {
    await work;
  } else {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, options.budgetMs);
      }),
    ]);
    clearTimeout(timer);
  }
  // A snapshot: names that arrive after the budget must not change the
  // answer already handed out.
  const resolved = new Map(names);
  return photos.map((photo) => ({
    ...photo,
    locationName: photo.locationCoords
      ? (resolved.get(positionKey(photo.locationCoords.lat, photo.locationCoords.lng)) ?? null)
      : null,
  }));
}
