import { TtlCache } from "@/lib/ttl-cache";

/**
 * The news route's cache of fetched feeds (app/api/news/route.ts).
 *
 * It used to be a plain Map keyed by feed id that no entry ever left, and a
 * custom feed is any URL a family typed, with a new id each time one is
 * added: every feed ever shown stayed in memory for the life of the
 * process, up to fifty items each with descriptions of any length. Now it is
 * a TtlCache (lib/ttl-cache.ts, as reader mode's article cache): a fixed
 * number of feeds, a cap on the bytes they hold together, the oldest
 * evicted first.
 *
 * Two ages: a feed is fresh for FEED_FRESH_MS and fetched again after that,
 * but its last items are kept for FEED_KEEP_MS so that a feed that fails to
 * load shows what it had (as it always did) rather than nothing. After that
 * it goes.
 */

export const FEED_FRESH_MS = 10 * 60 * 1000;
export const FEED_KEEP_MS = 6 * 60 * 60 * 1000;
/** Ten catalogue feeds, and up to twenty custom ones per family: room for several households. */
export const MAX_CACHED_FEEDS = 200;
export const MAX_CACHED_FEED_BYTES = 32 * 1024 * 1024;

export interface CachedFeed<T> {
  items: T[];
  fetchedAt: number;
}

export function newsFeedCache<T>(options: { now?: () => number } = {}): TtlCache<CachedFeed<T>> {
  return new TtlCache<CachedFeed<T>>(MAX_CACHED_FEEDS, FEED_KEEP_MS, {
    now: options.now,
    maxBytes: MAX_CACHED_FEED_BYTES,
    sizeOf: (feed) => Buffer.byteLength(JSON.stringify(feed.items)),
  });
}

/**
 * The key: the feed's id and its address. A custom feed whose address was
 * edited keeps its id, and must not be answered with the old address's items.
 */
export function feedCacheKey(feed: { id: string; url: string }): string {
  return `${feed.id}\n${feed.url}`;
}

/** Whether a cached feed is still fresh enough to show without fetching it again. */
export function isFresh(feed: CachedFeed<unknown>, now: number = Date.now()): boolean {
  return now - feed.fetchedAt < FEED_FRESH_MS;
}
