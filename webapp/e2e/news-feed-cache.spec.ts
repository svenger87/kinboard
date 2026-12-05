import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { GET as newsGet } from "../src/app/api/news/route";
import {
  FEED_FRESH_MS,
  FEED_KEEP_MS,
  MAX_CACHED_FEED_BYTES,
  MAX_CACHED_FEEDS,
  feedCacheKey,
  isFresh,
  newsFeedCache,
} from "../src/lib/news-feed-cache";
import { STUB_FAMILY, installRouteDbStub, routeDbAnswer, rows, stubCookie } from "./helpers/route-db-stub";

/**
 * The news route keeps the feeds it fetched in memory, so that a screen
 * reloading the news panel does not fetch every feed again. That cache was a
 * plain Map keyed by feed id that nothing ever left; custom feeds are any
 * address a family typed, each with a new id. Now it is a TtlCache (as
 * reader mode's article cache) with a cap by count and by bytes, kept by the
 * feed's address as well as its id.
 */

installRouteDbStub();

test.describe("the cache itself", () => {
  test("never holds more feeds than its limit, evicting the oldest", () => {
    const cache = newsFeedCache<{ title: string }>();
    for (let i = 0; i < MAX_CACHED_FEEDS + 50; i++) {
      cache.set(feedCacheKey({ id: `custom:${i}`, url: `https://feed-${i}.example/rss` }), {
        items: [{ title: `t${i}` }],
        fetchedAt: Date.now(),
      });
    }
    expect(cache.size).toBe(MAX_CACHED_FEEDS);
    expect(cache.get(feedCacheKey({ id: "custom:0", url: "https://feed-0.example/rss" }))).toBeUndefined();
    const last = MAX_CACHED_FEEDS + 49;
    expect(cache.get(feedCacheKey({ id: `custom:${last}`, url: `https://feed-${last}.example/rss` }))?.items).toEqual([
      { title: `t${last}` },
    ]);
  });

  test("never holds more bytes than its limit, however large the feeds", () => {
    const cache = newsFeedCache<{ description: string }>();
    // Fifty items of 100 KB: about 5 MB a feed, as a large custom feed could be.
    const items = Array.from({ length: 50 }, () => ({ description: "x".repeat(100 * 1024) }));
    for (let i = 0; i < 40; i++) cache.set(`big-${i}`, { items, fetchedAt: Date.now() });
    expect(cache.byteSize).toBeLessThanOrEqual(MAX_CACHED_FEED_BYTES);
    expect(cache.size).toBeLessThan(40);
    expect(cache.get("big-0")).toBeUndefined();
    expect(cache.get("big-39")).toBeDefined();
  });

  test("a feed is fresh for ten minutes, kept as a fallback after that, and gone after the keep time", () => {
    let now = 1_000_000;
    const cache = newsFeedCache<string>({ now: () => now });
    cache.set("a", { items: ["one"], fetchedAt: now });
    expect(isFresh(cache.get("a")!, now)).toBe(true);
    now += FEED_FRESH_MS;
    expect(isFresh(cache.get("a")!, now), "stale, but still there for a failed fetch").toBe(false);
    now += FEED_KEEP_MS;
    expect(cache.get("a")).toBeUndefined();
  });
});

test.describe("the route", () => {
  const realFetch = globalThis.fetch;
  let fetched: string[] = [];
  let answer: (url: string) => { status: number; body: string };

  const rss = (title: string) =>
    `<?xml version="1.0"?><rss version="2.0"><channel><title>F</title><item><title>${title}</title><link>https://example.com/${encodeURIComponent(title)}</link><pubDate>Mon, 01 Dec 2026 10:00:00 GMT</pubDate></item></channel></rss>`;

  test.beforeEach(() => {
    fetched = [];
    answer = (url) => ({ status: 200, body: rss(`from ${url}`) });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const db = routeDbAnswer(input, init);
      if (db) return db;
      const url = String(input instanceof Request ? input.url : input);
      fetched.push(url);
      const a = answer(url);
      return new Response(a.body, { status: a.status, headers: { "content-type": "application/rss+xml" } });
    }) as typeof fetch;
  });
  test.afterEach(() => {
    globalThis.fetch = realFetch;
  });

  let n = 0;
  function customFeed(url: string) {
    const id = `custom:cache-spec-${Date.now()}-${n++}`;
    rows.settings = [{ family_id: STUB_FAMILY, key: "news_custom_feeds", value: [{ id, url, name: "Mine" }] }];
    return id;
  }
  async function titles(id: string) {
    const res = await newsGet(new NextRequest(`http://localhost/api/news?sources=${encodeURIComponent(id)}`, { headers: { cookie: stubCookie } }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { news: Array<{ title: string }> };
    return body.news.map((i) => i.title);
  }

  test("a second request within ten minutes is answered from the cache", async () => {
    const id = customFeed(`https://feed-a-${n}.example/rss`);
    const first = await titles(id);
    expect(await titles(id)).toEqual(first);
    expect(fetched).toHaveLength(1);
  });

  test("a custom feed whose address was edited is fetched from the new address, not answered from the old", async () => {
    const id = customFeed(`https://old-${n}.example/rss`);
    const oldUrl = (rows.settings[0].value as Array<{ url: string }>)[0].url;
    expect(await titles(id)).toEqual([`from ${oldUrl}`]);
    const newUrl = `https://new-${n}.example/rss`;
    rows.settings = [{ family_id: STUB_FAMILY, key: "news_custom_feeds", value: [{ id, url: newUrl, name: "Mine" }] }];
    expect(await titles(id)).toEqual([`from ${newUrl}`]);
    expect(fetched).toEqual([oldUrl, newUrl]);
  });

  test("the route keeps no unbounded Map of its own", () => {
    const source = readFileSync(join(__dirname, "..", "src", "app", "api", "news", "route.ts"), "utf8");
    expect(source).not.toMatch(/^const \w+[^=\n]*=\s*new Map\b/m);
    expect(source).toContain("newsFeedCache");
  });
});
