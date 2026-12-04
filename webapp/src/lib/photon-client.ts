import { PHOTON_LANGUAGES, placeFromPhoton, type LocationResult, type PhotonFeature } from "@/lib/location-search";
import { appUserAgent } from "@/lib/user-agent";

/**
 * Tiedenwerk's side of the Location field's place search: the request to Photon,
 * made from the server rather than the browser.
 *
 * From the server, Tiedenwerk can do what a public geocoder asks of a client and
 * a browser cannot:
 *
 *   - say who it is. Browsers drop a page's User-Agent header, so a request
 *     from the field reached the service as an anonymous browser;
 *   - answer a repeated search from its cache. A household types the same
 *     dentist, school and grandparents' street over and over, and every pause
 *     in typing used to be a fresh request;
 *   - share one in-flight request between screens asking the same thing.
 *
 * PHOTON_URL points it at another Photon, a self-hosted one say; the default is
 * komoot's public instance, which asks only that use stays reasonable.
 *
 * The same machinery answers the photo code's reverse lookups
 * (reversePhoton): a position in, the nearest place out, cached the same
 * day-long way.
 */

export const DEFAULT_PHOTON_URL = "https://photon.komoot.io";
const USER_AGENT = appUserAgent();
const TIMEOUT_MS = 5_000;

/** Search answers change rarely; a day keeps a household's repeats local. */
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** Bounded so a busy install cannot grow it without limit: oldest out first. */
const CACHE_MAX = 500;

export class PhotonError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "PhotonError";
  }
}

/** The configured Photon's base URL, without a trailing slash; the public one by default. */
export function photonBaseUrl(env: string | undefined = process.env.PHOTON_URL): string {
  const value = env?.trim();
  if (!value) return DEFAULT_PHOTON_URL;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return DEFAULT_PHOTON_URL;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return DEFAULT_PHOTON_URL;
  }
}

const cache = new Map<string, { at: number; results: PhotonFeature[] }>();
const inFlight = new Map<string, Promise<PhotonFeature[]>>();

/** For tests: start from an empty cache. */
export function clearPhotonCache(): void {
  cache.clear();
  inFlight.clear();
}

/**
 * The features Photon answers at `url`, from the cache when the same
 * request was made within the last day. Search and reverse share the
 * machinery: both are one household asking about places, and both
 * deserve the same day of not asking again.
 */
async function fetchPhotonFeatures(
  url: string,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<PhotonFeature[]> {
  const hit = cache.get(url);
  if (hit && now - hit.at < CACHE_TTL_MS) {
    // Refresh its place in the eviction order.
    cache.delete(url);
    cache.set(url, hit);
    return hit.results;
  }

  const pending = inFlight.get(url);
  if (pending) return pending;

  const request = (async () => {
    const response = await fetchImpl(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new PhotonError(`Photon answered ${response.status}`, response.status);
    const body = (await response.json()) as { features?: PhotonFeature[] };
    const results = body.features ?? [];

    cache.set(url, { at: now, results });
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
    return results;
  })();

  inFlight.set(url, request);
  try {
    return await request;
  } finally {
    inFlight.delete(url);
  }
}

/**
 * The places Photon finds for `params` (built by photonSearchParams), from the
 * cache when the same search was made within the last day.
 */
export async function searchPhoton(
  params: URLSearchParams,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<LocationResult[]> {
  const query = new URLSearchParams([...params.entries()].sort(([a], [b]) => a.localeCompare(b))).toString();
  const url = `${photonBaseUrl()}/api/?${query}`;
  const features = await fetchPhotonFeatures(url, fetchImpl, now);
  return features.map(placeFromPhoton).filter((r): r is LocationResult => r !== null);
}

/**
 * What Photon knows about the place at a position: the features nearest
 * it, nearest first. The caller rounds the position first (the photo
 * code asks at three decimals, a street's worth), so a household's
 * photos at one place share one cached answer.
 *
 * The name is asked for in the language the board is reading. Photon
 * keeps names in only a few languages (PHOTON_LANGUAGES); a board
 * reading another is asked in English instead — the fallback every
 * board can read — rather than the place's own language, which a
 * board may have no font for (a Thai beach named in Thai prints as
 * blank boxes on a screen with no Thai in it). The language rides in
 * the URL, so the shared cache keeps each language's answers apart.
 */
export async function reversePhoton(
  lat: number,
  lon: number,
  language: string,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<PhotonFeature[]> {
  const lang = (PHOTON_LANGUAGES as readonly string[]).includes(language) ? language : "en";
  const url = `${photonBaseUrl()}/reverse?lat=${lat}&lon=${lon}&lang=${lang}`;
  return fetchPhotonFeatures(url, fetchImpl, now);
}
