import { NextRequest, NextResponse } from "next/server";
import {
  DEFAULT_NEWS_SOURCES,
  getProvider,
  isCustomFeedId,
  customFeedAsProvider,
  type NewsProvider,
} from "@/lib/news-providers";
import { loadCustomFeeds } from "@/lib/news-custom-feeds";
import { parseFeed } from "@/lib/rss-parser";
import { validateExternalUrl } from "@/lib/validate-external-url";
import { safeFetch } from "@/lib/safe-fetch";
import { readCappedText } from "@/lib/http-text";
import { isDemoMode, getDemoNewsItems } from "@/lib/demo-news";
import { browserCompatibleUserAgent } from "@/lib/user-agent";
import { newsFeedCache, feedCacheKey, isFresh } from "@/lib/news-feed-cache";
import { requireSession, familyMatchesSession } from "@/lib/require-session";

interface NewsItem {
  title: string;
  link: string;
  pubDate: string;
  description?: string;
  image?: string;
  category?: string;
  /** ID of the news provider, e.g. "spiegel". Lets the UI badge each item. */
  source: string;
  /** Display name of the source */
  sourceName: string;
}

// Per-feed cache so swapping sources doesn't invalidate everything. Fresh
// for 10 minutes (keeps RSS publishers happy, news fresh enough); bounded by
// count and bytes, and kept by address as well as id (lib/news-feed-cache.ts).
const providerCache = newsFeedCache<NewsItem>();

// Raised from 15/40. Fifteen headlines per source is roughly a day for a
// wire service, which meant a household with two sources ran out of news
// by evening. Publishers commonly ship 50-100 items per feed, so this
// takes more of what has already been fetched rather than fetching more.
const MAX_ITEMS_PER_SOURCE = 50;
const MAX_ITEMS_TOTAL = 150;

// The discover route's ceiling, for the same reason (it says why it truncates
// rather than refuses): a custom feed is any URL a family typed.
const MAX_FEED_BYTES = 8 * 1024 * 1024;

/**
 * Feed parsing moved to `lib/rss-parser` when custom feeds arrived —
 * the discovery endpoint needs the same logic, and the inline version
 * only understood RSS `<item>`, so any Atom feed a user added would
 * have come back empty with nothing to explain why.
 */
function toNewsItems(xml: string, provider: NewsProvider): NewsItem[] {
  const feed = parseFeed(xml, MAX_ITEMS_PER_SOURCE);
  if (!feed) return [];
  return feed.items.map((item) => ({
    title: item.title,
    link: item.link,
    pubDate: item.pubDate,
    description: item.description,
    image: item.image,
    category: item.category,
    source: provider.id,
    sourceName: provider.name,
  }));
}

async function fetchProvider(provider: NewsProvider): Promise<NewsItem[]> {
  const key = feedCacheKey(provider);
  const cached = providerCache.get(key);
  if (cached && isFresh(cached)) {
    return cached.items;
  }

  // Catalog URLs are compiled in; custom ones came from a settings row
  // and are re-checked on every fetch. See lib/news-custom-feeds.ts.
  if (isCustomFeedId(provider.id) && !validateExternalUrl(provider.url).ok) {
    return [];
  }

  try {
    // Catalog feeds could use plain fetch, but routing both through the
    // same call means a custom feed can never be the one that skips the
    // address check by accident.
    const response = await safeFetch(provider.url, {
      // A feed is a web page, not an API: the browser-compatible header
      // (lib/user-agent.ts says why it carries no link).
      headers: { "User-Agent": browserCompatibleUserAgent("news") },
      // 10s connection budget — slow feeds shouldn't block the others
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      // Stale cache wins over hard failure
      return cached?.items ?? [];
    }
    // Capped, and in the feed's own charset (lib/http-text.ts).
    const xml = await readCappedText(response, MAX_FEED_BYTES);
    const items = toNewsItems(xml, provider);
    providerCache.set(key, { items, fetchedAt: Date.now() });
    return items;
  } catch (err) {
    console.error(`[news] fetch ${provider.id} failed:`, err);
    return cached?.items ?? [];
  }
}

export async function GET(request: NextRequest) {
  // A signed-in device only. The route fetches feeds on the caller's behalf,
  // including the family's own, which it used to find by a family id from
  // the query string — so anyone who had that id could read the family's
  // feed list back through it.
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  // On public-demo deployments (TIEDENWERK_DEMO_FAMILY_CODE set on the
  // server), short-circuit with synthetic articles instead of fetching
  // real RSS. Avoids re-displaying copyrighted publisher content to
  // anonymous demo visitors. Self-hosters running their own household
  // never hit this branch.
  if (isDemoMode()) {
    const items = getDemoNewsItems();
    const providerSet = new Map<string, { id: string; name: string; lang: string }>();
    for (const item of items) {
      providerSet.set(item.source, { id: item.source, name: item.sourceName, lang: "en" });
    }
    return NextResponse.json({
      news: items,
      providers: [...providerSet.values()],
    });
  }

  const sourcesParam = request.nextUrl.searchParams.get("sources");
  const requested = sourcesParam
    ? sourcesParam.split(",").map((s) => s.trim()).filter(Boolean)
    : DEFAULT_NEWS_SOURCES;

  // Custom ids only mean something in the context of a family, so they
  // resolve against that family's saved feeds — the session's family. A
  // family_id the client still sends must be that same family.
  const requestedFamilyId = request.nextUrl.searchParams.get("family_id");
  if (!familyMatchesSession(auth.session, requestedFamilyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }
  const familyId = auth.session.familyId;
  const custom = requested.some(isCustomFeedId) ? await loadCustomFeeds(familyId) : [];

  // Resolve & sanitize: drop unknown IDs silently, fall back to defaults if empty
  const providers: NewsProvider[] = requested
    .map((id) => {
      if (!isCustomFeedId(id)) return getProvider(id);
      const feed = custom.find((f) => f.id === id);
      return feed ? customFeedAsProvider(feed) : undefined;
    })
    .filter((p): p is NewsProvider => Boolean(p));
  const effective = providers.length > 0
    ? providers
    : DEFAULT_NEWS_SOURCES.map(getProvider).filter((p): p is NewsProvider => Boolean(p));

  if (effective.length === 0) {
    return NextResponse.json({ news: [], providers: [] });
  }

  // Parallel fetch
  const results = await Promise.all(effective.map(fetchProvider));
  const merged = results.flat();

  // Dedupe by canonical link, sort newest-first, cap
  const seen = new Set<string>();
  const deduped: NewsItem[] = [];
  for (const item of merged) {
    if (!item.link || seen.has(item.link)) continue;
    seen.add(item.link);
    deduped.push(item);
  }
  deduped.sort((a, b) => {
    const ad = a.pubDate ? new Date(a.pubDate).getTime() : 0;
    const bd = b.pubDate ? new Date(b.pubDate).getTime() : 0;
    return bd - ad;
  });

  return NextResponse.json({
    news: deduped.slice(0, MAX_ITEMS_TOTAL),
    providers: effective.map((p) => ({ id: p.id, name: p.name, lang: p.lang })),
  });
}

