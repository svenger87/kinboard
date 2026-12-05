import { test, expect } from "@playwright/test";
import { lookup } from "node:dns/promises";
import { hostname } from "node:os";
import { NextRequest } from "next/server";
import { JSDOM } from "jsdom";
import { GET as articleGet } from "../src/app/api/news/article/route";
import { TtlCache } from "../src/lib/ttl-cache";
import { isPrivateOrLoopbackHostname } from "../src/lib/validate-external-url";
import { SESSION_ROW, STUB_FAMILY, routeDbAnswer, stubCookie, installRouteDbStub } from "./helpers/route-db-stub";

/**
 * Reader mode (/api/news/article) makes the server fetch a news page.
 *
 * It used to check the session only when the request named a family, and to
 * read only the catalogue's hosts and the family's own feed hosts, so links
 * from a feed like Hacker News always opened in a new tab. Now every request
 * needs a session, and any public http(s) page may be read: the fetch goes
 * through safeFetch, which refuses private, loopback, link-local and
 * metadata addresses by name, by DNS answer and at every redirect. A
 * bounded cache and a per-family limit keep the cost in check.
 *
 * The route runs in process against a stand-in database. The "web" is a
 * stand-in for the global fetch that safeFetch itself calls, after its own
 * checks — so every address check below is safeFetch's real one, and any
 * request that got past it is recorded in `pages`.
 */

installRouteDbStub();

const realFetch = globalThis.fetch;
let pages: string[] = [];
type Answer = { status?: number; type?: string; body?: string; location?: string };
let web: (url: string) => Answer;

const para = "<p>Some long enough paragraph of article text, so that the page reads as an article. </p>";
const ARTICLE_HTML = `<!doctype html><html><head><title>A headline</title></head><body><article><h1>A headline</h1>${para.repeat(30)}</article></body></html>`;

test.beforeEach(() => {
  pages = [];
  web = () => ({ body: ARTICLE_HTML });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const db = routeDbAnswer(input, init);
    if (db) return db;
    const url = String(input instanceof Request ? input.url : input);
    pages.push(url);
    const p = web(url);
    const headers: Record<string, string> = { "content-type": p.type ?? "text/html; charset=utf-8" };
    if (p.location) headers.location = p.location;
    return new Response(p.body ?? "", { status: p.status ?? 200, headers });
  }) as typeof fetch;
});

test.afterEach(() => {
  globalThis.fetch = realFetch;
});

let n = 0;
/** A fresh URL on an arbitrary site, so no test reads another's cache. */
const fresh = (host = "news.reader-any-site.example") => `https://${host}/item/${Date.now()}-${n++}`;

const read = (url: string, cookie: string | null = stubCookie, extra = "") =>
  articleGet(new NextRequest(`http://localhost/api/news/article?url=${encodeURIComponent(url)}${extra}`, { headers: cookie ? { cookie } : {} }));

async function result(url: string) {
  const res = await read(url);
  expect(res.status).toBe(200);
  return (await res.json()) as { readable: boolean; reason?: string; contentHtml?: string };
}

test.describe("the session", () => {
  test("without a session reader mode answers 401 and fetches nothing", async () => {
    const res = await read(fresh(), null);
    expect(res.status).toBe(401);
    expect(pages).toEqual([]);
  });

  test("without a session a request naming a family is refused too", async () => {
    const res = await read(fresh(), null, `&family_id=${STUB_FAMILY}`);
    expect(res.status).toBe(401);
    expect(pages).toEqual([]);
  });

  test("a session for another family is refused", async () => {
    const res = await read(fresh(), stubCookie, "&family_id=00000000-0000-4000-8000-000000000000");
    expect(res.status).toBe(401);
    expect(pages).toEqual([]);
  });
});

test.describe("any public site", () => {
  test("an article on a site outside the catalogue is read, and the second read comes from the cache", async () => {
    const url = fresh();
    expect((await result(url)).readable).toBe(true);
    expect((await result(url)).readable).toBe(true);
    expect(pages).toEqual([url]);
  });

  test("an answer that is not HTML is not read", async () => {
    for (const type of ["application/json", "image/png", "application/pdf", "text/plain"]) {
      web = () => ({ type, body: ARTICLE_HTML });
      const r = await result(fresh());
      expect(r.readable, type).toBe(false);
      expect(r.reason, type).toBe("not-html");
    }
  });

  test("an address with a user name or password is not fetched", async () => {
    const r = await result("https://user:pw@news.reader-any-site.example/x");
    expect(r).toMatchObject({ readable: false, reason: "invalid-url" });
    expect(pages).toEqual([]);
  });

  for (const url of ["ftp://news.reader-any-site.example/x", "file:///etc/passwd", "javascript:alert(1)", "not a url"]) {
    test(`${url} is not fetched`, async () => {
      expect((await result(url)).readable).toBe(false);
      expect(pages).toEqual([]);
    });
  }
});

test.describe("addresses inside the network stay out of reach", () => {
  for (const url of [
    "http://127.0.0.1/",
    "http://127.1:8080/",
    "http://localhost:3000/api/health",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://10.0.0.1/admin",
    "http://172.16.0.1/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.100.100.200/latest/meta-data/",
    "http://[fe80::1]/",
    "http://0.0.0.0/",
  ]) {
    test(`${url} is refused`, async () => {
      const r = await result(url);
      expect(r).toMatchObject({ readable: false, reason: "address-not-allowed" });
      expect(pages).toEqual([]);
    });
  }

  for (const target of ["http://169.254.169.254/latest/meta-data/", "http://127.0.0.1:5432/", "http://192.168.0.10/", "http://localhost/"]) {
    test(`a redirect to ${target} is refused at the hop`, async () => {
      const start = fresh();
      web = (u) => (u === start ? { status: 302, location: target } : { body: ARTICLE_HTML });
      const r = await result(start);
      expect(r).toMatchObject({ readable: false, reason: "address-not-allowed" });
      expect(pages).toEqual([start]);
    });
  }

  test("a DNS name that resolves to a private address is refused", async () => {
    // Names that resolve through the hosts file on a usual Linux machine.
    const names: string[] = [];
    for (const name of [hostname(), "ip6-localhost", "ip6-loopback", "localhost.localdomain"]) {
      if (isPrivateOrLoopbackHostname(name)) continue; // refused by name already; this is about DNS
      const answers = await lookup(name, { all: true }).catch(() => []);
      if (answers.length > 0 && answers.every((a) => isPrivateOrLoopbackHostname(a.address))) names.push(name);
    }
    expect(names.length, "no name here resolves to a private address").toBeGreaterThan(0);
    for (const name of names) {
      const r = await result(`http://${name}/article`);
      expect(r, name).toMatchObject({ readable: false, reason: "address-not-allowed" });
    }
    expect(pages).toEqual([]);
  });
});

test.describe("what an arbitrary site's page becomes", () => {
  test("script, handlers, javascript: links, frames and forms do not survive; links and pictures are absolute and send no Referer", async () => {
    const url = "https://hostile.reader-any-site.example/2026/story.html";
    web = () => ({
      body: `<!doctype html><html><head><title>Story</title><script>steal(document.cookie)</script></head><body><article>
        <h1>Story</h1>
        ${para.repeat(10)}
        <p>Read <a href="/related/1">the related story</a> or <a href="javascript:alert(document.cookie)">this</a>
        or <a href="https://other.example/x" onclick="steal()">that</a>.</p>
        <figure><img src="images/photo.jpg" onerror="steal()" alt="A photo"></figure>
        <iframe src="https://evil.example/frame"></iframe>
        <form action="https://evil.example/collect" method="post"><input name="pin"><button>Send</button></form>
        <svg onload="steal()"><script>steal()</script></svg>
        <object data="https://evil.example/x.swf"></object>
        <img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" alt="inline">
        ${para.repeat(10)}
      </article></body></html>`,
    });
    const r = await result(url);
    expect(r.readable).toBe(true);
    const html = r.contentHtml ?? "";
    for (const bad of ["<script", "onerror", "onclick", "onload", "javascript:", "<iframe", "<form", "<input", "<button", "<svg", "<object"]) {
      expect(html.toLowerCase(), bad).not.toContain(bad);
    }
    const doc = new JSDOM(html).window.document;
    const links = [...doc.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toContain("https://hostile.reader-any-site.example/related/1");
    for (const a of links) {
      expect(a.getAttribute("href") ?? "", "every link is absolute http(s) or has none").toMatch(/^(https?:|$)/);
      expect(a.getAttribute("rel")).toContain("noreferrer");
      expect(a.getAttribute("target")).toBe("_blank");
    }
    const imgs = [...doc.querySelectorAll("img")];
    // An inline data: picture is kept (DOMPurify allows it on <img>): it
    // makes no request, and an SVG shown as an <img> runs no script.
    expect(imgs.map((i) => i.getAttribute("src")?.replace(/^data:.*/, "data:"))).toEqual([
      "https://hostile.reader-any-site.example/2026/images/photo.jpg",
      "data:",
    ]);
    for (const img of imgs) {
      expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
      // No attribute that would make the browser send credentials to the site.
      expect(img.hasAttribute("crossorigin")).toBe(false);
    }
  });
});

test.describe("the cost per family", () => {
  test("past 30 fetches in five minutes a family's further pages are not fetched; cached ones still are", async () => {
    const before = SESSION_ROW.family_id;
    SESSION_ROW.family_id = `c1a0de00-5e55-4000-8000-${String(Date.now()).slice(-12)}`;
    try {
      const first = fresh();
      expect((await result(first)).readable).toBe(true);
      for (let i = 1; i < 30; i++) expect((await result(fresh())).readable).toBe(true);
      expect(pages).toHaveLength(30);

      const over = await result(fresh());
      expect(over).toMatchObject({ readable: false, reason: "rate-limited" });
      expect(pages).toHaveLength(30);
      // From the cache: no fetch, so no limit.
      expect((await result(first)).readable).toBe(true);
    } finally {
      SESSION_ROW.family_id = before;
    }
  });
});

test.describe("the cache", () => {
  test("never holds more than its limit, evicting the oldest", () => {
    const cache = new TtlCache<number>(3, 60_000);
    for (let i = 0; i < 1000; i++) cache.set(`k${i}`, i);
    expect(cache.size).toBe(3);
    expect(cache.get("k0")).toBeUndefined();
    expect(cache.get("k996")).toBeUndefined();
    expect([cache.get("k997"), cache.get("k998"), cache.get("k999")]).toEqual([997, 998, 999]);
  });

  test("never holds more bytes than its limit, evicting the oldest", () => {
    const cache = new TtlCache<string>(100, 60_000, { maxBytes: 10, sizeOf: (v) => v.length });
    cache.set("a", "xxxx");
    cache.set("b", "xxxx");
    cache.set("c", "xxxx"); // 12 > 10: a goes
    expect(cache.get("a")).toBeUndefined();
    expect(cache.byteSize).toBe(8);
    cache.set("big", "x".repeat(11)); // heavier than the whole cache: not kept
    expect(cache.get("big")).toBeUndefined();
    expect(cache.byteSize).toBeLessThanOrEqual(10);
    expect(cache.get("c")).toBe("xxxx");
  });

  test("storing a key again makes it the newest", () => {
    const cache = new TtlCache<string>(2, 60_000);
    cache.set("a", "1");
    cache.set("b", "2");
    cache.set("a", "3");
    cache.set("c", "4");
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe("3");
    expect(cache.get("c")).toBe("4");
  });

  test("an expired entry is not served, and expired entries are dropped on the next store", () => {
    let now = 1_000;
    const cache = new TtlCache<string>(10, 100, { now: () => now, maxBytes: 100, sizeOf: (v) => v.length });
    cache.set("a", "1");
    cache.set("b", "2");
    now += 50;
    cache.set("c", "3");
    now += 60; // a and b have expired, c has not
    expect(cache.get("a")).toBeUndefined();
    cache.set("d", "4");
    expect(cache.size).toBe(2);
    expect(cache.byteSize).toBe(2);
    expect(cache.get("c")).toBe("3");
    expect(cache.get("d")).toBe("4");
  });

  test("refuses a limit that would not bound anything", () => {
    expect(() => new TtlCache(0, 1)).toThrow(RangeError);
    expect(() => new TtlCache(Number.POSITIVE_INFINITY, 1)).toThrow(RangeError);
    expect(() => new TtlCache<string>(1, 1, { maxBytes: Number.POSITIVE_INFINITY, sizeOf: (v) => v.length })).toThrow(RangeError);
  });
});
