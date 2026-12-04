import { appUserAgent } from "@/lib/user-agent";
import type { NominatimAddress } from "@/lib/location-search";

/**
 * Tiedenwerk's side of OpenStreetMap's Nominatim service — the reserve
 * geocoder, asked only when Photon cannot answer (see lib/photo-place).
 *
 * Nominatim's usage policy asks more of a client than Photon's does, so
 * this client is built to it:
 *
 *   - it says who it is: the same identifying User-Agent every service
 *     Tiedenwerk calls gets (browsers cannot send one of their own,
 *     which is one reason the call is made from the server);
 *   - it caches: an answer is kept for a day, and a position is asked
 *     about once — the photo code rounds positions to three decimals
 *     before asking, so a household's photos at one place share it;
 *   - it does not hurry: the policy allows at most one request a
 *     second, so requests are spaced a little over a second apart,
 *     however many screens ask at once.
 *
 * Names are asked for in the language the board is reading, with
 * English behind it (accept-language: "zh,en", say): left to itself
 * the service answers in the place's own language, and a name in a
 * script the board has no font for — Thai, say — prints as blank
 * boxes. The cache is kept per language for the same reason.
 *
 * NOMINATIM_URL points it at another Nominatim, a self-hosted one say;
 * the default is OpenStreetMap's public instance.
 */

export const DEFAULT_NOMINATIM_URL = "https://nominatim.openstreetmap.org";
const USER_AGENT = appUserAgent();
const TIMEOUT_MS = 5_000;

/** An answer changes rarely; a day keeps a household's repeats local. */
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** Bounded so a busy install cannot grow it without limit: oldest out first. */
const CACHE_MAX = 500;
/** The usage policy's one request a second, with a little air around it. */
const MIN_GAP_MS = 1_100;

export class NominatimError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "NominatimError";
  }
}

/** The configured Nominatim's base URL, without a trailing slash; the public one by default. */
export function nominatimBaseUrl(env: string | undefined = process.env.NOMINATIM_URL): string {
  const value = env?.trim();
  if (!value) return DEFAULT_NOMINATIM_URL;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return DEFAULT_NOMINATIM_URL;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return DEFAULT_NOMINATIM_URL;
  }
}

const cache = new Map<string, { at: number; address: NominatimAddress | null }>();

/** Requests take their turn: each starts at least MIN_GAP_MS after the last. */
let lastRequestStart = 0;
let requestChain: Promise<unknown> = Promise.resolve();

/** For tests: start from an empty cache and no queue. */
export function clearNominatimCache(): void {
  cache.clear();
  lastRequestStart = 0;
  requestChain = Promise.resolve();
}

async function spaced<T>(fn: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    const wait = Math.max(0, lastRequestStart + MIN_GAP_MS - Date.now());
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    lastRequestStart = Date.now();
    return fn();
  };
  const result = requestChain.then(run, run);
  requestChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/**
 * The address Nominatim gives for a position — city-sized at zoom 10,
 * which is the size of name a photo frame prints — or null when it has
 * none (the middle of an ocean, say). The caller rounds the position
 * first (the photo code asks at three decimals, a street's worth), so
 * a household's photos at one place share one cached answer, kept
 * apart per language asked in.
 */
export async function reverseNominatim(
  lat: number,
  lon: number,
  language: string,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<NominatimAddress | null> {
  const key = `${language}|${lat},${lon}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_TTL_MS) {
    // Refresh its place in the eviction order.
    cache.delete(key);
    cache.set(key, hit);
    return hit.address;
  }

  // The board's language first, English behind it: the service takes
  // the first of the two it has a name in.
  const preference = language === "en" ? "en" : `${language},en`;
  const address = await spaced(async () => {
    const url = `${nominatimBaseUrl()}/reverse?lat=${lat}&lon=${lon}&format=jsonv2&zoom=10&addressdetails=1&accept-language=${preference}`;
    const response = await fetchImpl(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new NominatimError(`Nominatim answered ${response.status}`, response.status);
    const body = (await response.json()) as { address?: NominatimAddress };
    return body.address ?? null;
  });

  cache.set(key, { at: now, address });
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return address;
}
