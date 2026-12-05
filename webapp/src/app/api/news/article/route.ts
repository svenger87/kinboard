import { NextRequest, NextResponse } from "next/server";
import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import DOMPurify from "isomorphic-dompurify";
import { isDemoMode, findDemoArticle } from "@/lib/demo-news";
import { safeFetch, isBlockedAddressError } from "@/lib/safe-fetch";
import { familyMatchesSession, requireSession } from "@/lib/require-session";
import { browserCompatibleUserAgent } from "@/lib/user-agent";
import { decodeBody } from "@/lib/http-text";
import { TtlCache } from "@/lib/ttl-cache";
import { hitLimit } from "@/lib/rate-limit";

// Extracts the main article content from a news URL using Mozilla
// Readability (the same library that powers Firefox Reader View),
// sanitizes the resulting HTML to drop scripts/handlers/dangerous
// protocols, and returns clean content the client can render in a
// Sheet without iframing the publisher's site.
//
// Why server-side: jsdom is heavy (~10 MB+) and CORS would block
// us from fetching arbitrary news sites client-side anyway.
//
// Which sites: any public http(s) address, for a signed-in screen. A feed
// such as Hacker News links to every site there is, so a list of allowed
// hosts left most of its items unreadable. What keeps this from being a
// general fetcher is everything around it: a session on every request;
// safeFetch, which refuses private, loopback, link-local and metadata
// addresses by name, by DNS answer at connect time, and at every redirect;
// no credentials in the URL; HTML only, capped in size and time; a bounded
// cache; and a per-family limit on fetches (READER_FETCHES_PER_WINDOW).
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
// An article can be up to MAX_ARTICLE_BYTES of text once extracted, so the
// cache holds a fixed number of them (lib/ttl-cache.ts), not every URL ever read.
const MAX_CACHED_ARTICLES = 100;
const MAX_CACHED_BYTES = 32 * 1024 * 1024;
const articleCache = new TtlCache<ArticleResult>(MAX_CACHED_ARTICLES, CACHE_TTL_MS, {
  maxBytes: MAX_CACHED_BYTES,
  sizeOf: (a) => Buffer.byteLength(a.contentHtml ?? "") + Buffer.byteLength(a.textContent ?? ""),
});

/**
 * Fetches (cache misses) one family may cause per window: 30 in 5 minutes.
 * Reading the news is a few articles a minute at most, from every screen of
 * the household together, and a cached article costs nothing; well beyond
 * that is a device using the server to fetch pages, which is refused with
 * the same "open it in a new tab" a page that can't be read gets.
 */
const READER_FETCHES_PER_WINDOW = 30;
const READER_WINDOW_MS = 5 * 60 * 1000;

/** The kinds of document reader mode reads; anything else opens in a new tab. */
const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);

async function fetchArticle(
  url: string,
  mayFetch: () => boolean,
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
  // A user name or password in the address would be sent to the site.
  if (parsedUrl.username || parsedUrl.password) {
    return { readable: false, url, reason: "invalid-url" };
  }

  const cached = articleCache.get(url);
  if (cached) return cached;
  if (!mayFetch()) return { readable: false, url, reason: "rate-limited" };

  try {
    // safeFetch refuses a private or loopback address by name, by every DNS
    // answer (also at connect time) and at every redirect hop.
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
    const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!HTML_TYPES.has(type)) {
      await response.body?.cancel().catch(() => undefined);
      return { readable: false, url, reason: "not-html" };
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
      // Pictures load from the article's site in the viewer's browser: no
      // Referer, so that site does not learn the board's own address (its
      // cookies are the board's origin's and never go there anyway).
      contentHtml: sanitized
        .replace(/<a /g, '<a target="_blank" rel="noopener noreferrer" ')
        .replace(/<img /g, '<img referrerpolicy="no-referrer" '),
      textContent: article.textContent?.trim() ?? "",
      lengthChars: article.length ?? sanitized.length,
    };
    articleCache.set(url, result);
    return result;
  } catch (err) {
    return {
      readable: false,
      url,
      // Also when the refusal came at connect time, wrapped by fetch.
      reason: isBlockedAddressError(err) ? "address-not-allowed" : err instanceof Error ? err.message : "unknown-error",
    };
  }
}

export async function GET(request: NextRequest) {
  // Reader mode makes this server fetch a page, so it answers signed-in
  // screens only — every request, not just those naming a family.
  const auth = await requireSession(request);
  if (!auth.ok) {
    return NextResponse.json({ readable: false, error: "not authenticated" }, { status: 401 });
  }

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

  // A family_id the request still sends must be the session's family.
  if (!familyMatchesSession(auth.session, request.nextUrl.searchParams.get("family_id"))) {
    return NextResponse.json({ readable: false, error: "not authenticated" }, { status: 401 });
  }

  const familyId = auth.session.familyId;
  const result = await fetchArticle(
    url,
    () => !hitLimit(`news-reader:${familyId}`, READER_FETCHES_PER_WINDOW, READER_WINDOW_MS).limited,
  );
  return NextResponse.json(result);
}
