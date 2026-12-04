import { NextRequest, NextResponse } from "next/server";
import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import DOMPurify from "isomorphic-dompurify";
import { NEWS_PROVIDERS, customFeedHosts } from "@/lib/news-providers";
import { loadCustomFeeds } from "@/lib/news-custom-feeds";
import { isDemoMode, findDemoArticle } from "@/lib/demo-news";
import { safeFetch, BlockedAddressError } from "@/lib/safe-fetch";
import { familyMatchesSession, requireSession } from "@/lib/require-session";
import { browserCompatibleUserAgent } from "@/lib/user-agent";
import { decodeBody } from "@/lib/http-text";

// Extracts the main article content from a news URL using Mozilla
// Readability (the same library that powers Firefox Reader View),
// sanitizes the resulting HTML to drop scripts/handlers/dangerous
// protocols, and returns clean content the client can render in a
// Sheet without iframing the publisher's site.
//
// Why server-side: jsdom is heavy (~10 MB+) and CORS would block
// us from fetching arbitrary news sites client-side anyway.
//
// Cache: in-process, 60-min per URL — articles are mostly immutable
// after publication and our traffic is tiny.

interface ArticleResult {
  readable: boolean;
  url: string;
  title?: string;
  byline?: string | null;
  excerpt?: string | null;
  siteName?: string | null;
  publishedAt?: string | null;
  contentHtml?: string;
  textContent?: string;
  lengthChars?: number;
  /** When readable: false, the client should fall back to opening the URL in a new tab */
  reason?: string;
}

const CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_ARTICLE_BYTES = 2 * 1024 * 1024;
const articleCache: Map<string, { data: ArticleResult; expiresAt: number }> = new Map();

const ALLOWED_HOSTS = new Set(
  NEWS_PROVIDERS.flatMap((p) => {
    try {
      const u = new URL(p.url);
      return [u.hostname];
    } catch {
      return [];
    }
  }),
);

// We also allow the canonical-content host of each provider in case the
// RSS uses a different subdomain than the article URL — e.g. RSS lives
// on `feeds.bbci.co.uk` but articles are on `www.bbc.com`. Pre-seed
// known mappings. Any other host is refused ("host-not-allowed") and the
// client opens the link in a new tab instead — so a feed whose items point
// at arbitrary sites (Hacker News) never opens in reader mode. A family's
// own feeds add their hosts for that family only (isHostAllowed below).
const HOST_ALIASES: Record<string, string[]> = {
  "feeds.bbci.co.uk": ["www.bbc.com", "www.bbc.co.uk"],
  "rss.nytimes.com": ["www.nytimes.com"],
  "newsfeed.zeit.de": ["www.zeit.de"],
  "feeds.arstechnica.com": ["arstechnica.com"],
};
for (const [_, hosts] of Object.entries(HOST_ALIASES)) {
  for (const h of hosts) ALLOWED_HOSTS.add(h);
}

/**
 * `extra` carries the hosts of one family's own feeds, and is never
 * merged into ALLOWED_HOSTS. A feed URL someone typed on their own
 * dashboard widens reader mode for that household only — otherwise the
 * first person to add a feed would quietly extend what every other
 * install's server is willing to fetch.
 */
function isHostAllowed(host: string, extra: ReadonlyArray<string> = []): boolean {
  // Exact match or one-level subdomain (`a.bbc.com` allowed if `bbc.com`).
  for (const h of [...ALLOWED_HOSTS, ...extra]) {
    if (host === h || host.endsWith("." + h)) return true;
  }
  return false;
}

async function fetchArticle(
  url: string,
  extraHosts: ReadonlyArray<string> = [],
): Promise<ArticleResult> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return { readable: false, url, reason: "invalid-url" };
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    return { readable: false, url, reason: "invalid-protocol" };
  }
  // Checked before the cache is consulted, not after. The cache is keyed
  // by URL and shared across families; looking up first would hand a
  // family an article from a host only some other family had allowed.
  if (!isHostAllowed(parsedUrl.hostname, extraHosts)) {
    return { readable: false, url, reason: "host-not-allowed" };
  }

  const cached = articleCache.get(url);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  try {
    // The host allowlist above limits the starting URL. safeFetch also checks
    // DNS at connection time and validates each redirect destination.
    const response = await safeFetch(url, {
      headers: {
        "User-Agent":
          browserCompatibleUserAgent("reader mode"),
        Accept: "text/html,application/xhtml+xml",
      },
      // 12-sec budget per article fetch
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) {
      return { readable: false, url, reason: `http-${response.status}` };
    }
    if (Number(response.headers.get("content-length")) > MAX_ARTICLE_BYTES) {
      return { readable: false, url, reason: "article-too-large" };
    }
    const bodyReader = response.body?.getReader();
    if (!bodyReader) return { readable: false, url, reason: "empty-response" };
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const { done, value } = await bodyReader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_ARTICLE_BYTES) {
        await bodyReader.cancel();
        return { readable: false, url, reason: "article-too-large" };
      }
      chunks.push(value);
    }
    // In the page's charset: header, then <meta charset>, else UTF-8.
    const html = decodeBody(Buffer.concat(chunks), response.headers.get("content-type"));

    // Build a virtual DOM scoped to the article URL so relative links
    // resolve against the publisher's origin.
    const dom = new JSDOM(html, { url });
    const reader = new Readability(dom.window.document);
    const article = reader.parse();

    if (!article || !article.content) {
      return { readable: false, url, reason: "extraction-failed" };
    }

    // Dedupe responsive-image variants. Some publishers (Spiegel,
    // notably) include the same image at multiple sizes inside a single
    // <figure> for art-direction reasons — Mozilla Readability keeps
    // both, which means the article body renders the same image twice.
    // Walk the parsed Readability output before sanitization and, for
    // each <figure>/<picture> with more than one <img>, keep only the
    // first. This is a structural fix (semantically a <figure> always
    // represents ONE image) and doesn't depend on URL-pattern guessing.
    const dedupeDom = new JSDOM(article.content);
    for (const wrapper of dedupeDom.window.document.querySelectorAll("figure, picture")) {
      const imgs = wrapper.querySelectorAll("img");
      if (imgs.length > 1) {
        for (let i = 1; i < imgs.length; i++) imgs[i].remove();
      }
    }
    const dedupedContent = dedupeDom.window.document.body.innerHTML;

    const sanitized = DOMPurify.sanitize(dedupedContent, {
      ALLOWED_TAGS: [
        "p",
        "br",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "ul",
        "ol",
        "li",
        "a",
        "strong",
        "em",
        "b",
        "i",
        "u",
        "blockquote",
        "code",
        "pre",
        "img",
        "figure",
        "figcaption",
        "hr",
        "div",
        "span",
        "table",
        "thead",
        "tbody",
        "tr",
        "th",
        "td",
      ],
      ALLOWED_ATTR: ["href", "src", "alt", "title", "loading"],
      ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|#)/i,
      // Force all <a> to open externally
      ADD_ATTR: ["target", "rel"],
    });

    // Post-process: ensure all anchors open in a new tab + add rel
    const result: ArticleResult = {
      readable: true,
      url,
      title: article.title ?? undefined,
      byline: article.byline ?? null,
      excerpt: article.excerpt ?? null,
      siteName: article.siteName ?? null,
      publishedAt: article.publishedTime ?? null,
      contentHtml: sanitized.replace(
        /<a /g,
        '<a target="_blank" rel="noopener noreferrer" ',
      ),
      textContent: article.textContent?.trim() ?? "",
      lengthChars: article.length ?? sanitized.length,
    };
    articleCache.set(url, { data: result, expiresAt: Date.now() + CACHE_TTL_MS });
    return result;
  } catch (err) {
    return {
      readable: false,
      url,
      reason: err instanceof BlockedAddressError ? "address-not-allowed" : err instanceof Error ? err.message : "unknown-error",
    };
  }
}

export async function GET(request: NextRequest) {
  const url = request.nextUrl.searchParams.get("url");
  if (!url) {
    return NextResponse.json(
      { readable: false, error: "missing url param" },
      { status: 400 },
    );
  }

  // Demo deployments: serve canned content for our synthetic articles
  // and refuse to proxy any other URL (we don't want to be a public
  // article-fetching proxy on the demo box).
  if (isDemoMode()) {
    const article = findDemoArticle(url);
    if (!article) {
      return NextResponse.json({
        readable: false,
        url,
        error: "Reader mode is disabled in demo mode for non-demo URLs.",
      });
    }
    const html = article.body.map((p) => `<p>${p}</p>`).join("\n");
    return NextResponse.json({
      readable: true,
      url,
      title: article.title,
      byline: null,
      excerpt: article.description,
      siteName: article.sourceName,
      publishedAt: article.pubDate,
      contentHtml: html,
      textContent: article.body.join("\n\n"),
      lengthChars: article.body.join("").length,
    });
  }

  // Only pay for the settings read when the URL isn't already covered by
  // the built-in catalog, which is the overwhelmingly common case.
  let extraHosts: string[] = [];
  const familyId = request.nextUrl.searchParams.get("family_id");
  if (familyId) {
    const auth = await requireSession(request);
    if (!auth.ok || !familyMatchesSession(auth.session, familyId)) {
      return NextResponse.json({ readable: false, error: "not authenticated" }, { status: 401 });
    }
    try {
      if (!isHostAllowed(new URL(url).hostname)) {
        extraHosts = customFeedHosts(await loadCustomFeeds(familyId));
      }
    } catch {
      // Malformed URL — fetchArticle reports it properly below.
    }
  }

  const result = await fetchArticle(url, extraHosts);
  return NextResponse.json(result);
}
