import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { charsetFromContentType, decodeBody, declaredCharset, readCappedBytes, readCappedText } from "../src/lib/http-text";

/**
 * Feeds and reader-mode articles in the charset they are in, read with a cap
 * (lib/http-text.ts). Custom feeds were read with `response.text()`: no size
 * limit, and always UTF-8, so an ISO-8859-1 feed showed "M�nchen".
 */

const latin1 = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)));
const RSS_LATIN1 = latin1(
  '<?xml version="1.0" encoding="ISO-8859-1"?><rss><channel><item><title>Grüße aus München</title></item></channel></rss>',
);
// 0x80 is € and 0x84 „ in windows-1252, control characters in ISO-8859-1 proper.
const RSS_1252 = Uint8Array.from([
  ...latin1('<?xml version="1.0" encoding="windows-1252"?><rss><item><title>'),
  0x84, ...latin1("Preis: 5 "), 0x80, 0x93,
  ...latin1("</title></item></rss>"),
]);

function stream(bytes: Uint8Array, contentType: string, chunk = 1000): Response {
  let at = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        if (at >= bytes.length) return c.close();
        c.enqueue(bytes.subarray(at, at + chunk));
        at += chunk;
      },
    }),
    { headers: { "content-type": contentType } },
  );
}

test.describe("charset", () => {
  test("an ISO-8859-1 feed by its XML declaration", () => {
    expect(decodeBody(RSS_LATIN1, "application/rss+xml")).toContain("Grüße aus München");
    // What the old read made of it.
    expect(new TextDecoder().decode(RSS_LATIN1)).not.toContain("München");
  });

  test("windows-1252: the euro sign and German quotes", () => {
    expect(decodeBody(RSS_1252, "text/xml")).toContain("„Preis: 5 €“");
  });

  test("the header wins over the declaration, and names its charset in any case and quoting", () => {
    expect(charsetFromContentType('text/xml; Charset="ISO-8859-1"')).toBe("windows-1252");
    expect(charsetFromContentType("text/html;charset=utf-8")).toBe("utf-8");
    expect(charsetFromContentType("text/html")).toBeNull();
    expect(charsetFromContentType("text/html; charset=no-such-thing")).toBeNull();
    const utf8Doc = new TextEncoder().encode('<?xml version="1.0" encoding="ISO-8859-1"?><t>München</t>');
    expect(decodeBody(utf8Doc, "text/xml; charset=utf-8")).toContain("München");
  });

  test("HTML by <meta charset> and by http-equiv", () => {
    const a = Uint8Array.from([...latin1('<html><head><meta charset="iso-8859-1"><title>'), 0xfc, ...latin1("ber</title>")]);
    expect(decodeBody(a, "text/html")).toContain("über");
    const b = latin1('<html><head><meta http-equiv="Content-Type" content="text/html; charset=windows-1252">');
    expect(declaredCharset(b)).toBe("windows-1252");
  });

  test("nothing declared, or an unknown label: UTF-8", () => {
    expect(decodeBody(new TextEncoder().encode("<rss>Köln</rss>"), null)).toBe("<rss>Köln</rss>");
    expect(decodeBody(new TextEncoder().encode('<?xml version="1.0" encoding="klingon"?><r>Köln</r>'), "")).toContain("Köln");
  });

  test("a byte-order mark beats a wrong header", () => {
    const bom = Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("Zürich")]);
    expect(decodeBody(bom, "text/xml; charset=iso-8859-1")).toBe("Zürich");
  });
});

test.describe("the capped reader", () => {
  test("stops at the cap and says so", async () => {
    const big = new Uint8Array(50_000).fill(0x61);
    const { bytes, truncated } = await readCappedBytes(stream(big, "text/xml"), 10_000);
    expect(truncated).toBe(true);
    expect(bytes.byteLength).toBeGreaterThanOrEqual(10_000);
    expect(bytes.byteLength).toBeLessThan(12_000);
  });

  test("a document under the cap comes back whole", async () => {
    const { bytes, truncated } = await readCappedBytes(stream(RSS_LATIN1, "text/xml", 7), 10_000);
    expect(truncated).toBe(false);
    expect(bytes).toEqual(RSS_LATIN1);
  });

  test("chunks split inside a character decode cleanly", async () => {
    const utf8 = new TextEncoder().encode("ü".repeat(100));
    expect(await readCappedText(stream(utf8, "text/plain; charset=utf-8", 3), 10_000)).toBe("ü".repeat(100));
  });
});

test("the feed routes and reader mode read through it", () => {
  const read = (...p: string[]) => readFileSync(join(__dirname, "..", "src", ...p), "utf8");
  const news = read("app", "api", "news", "route.ts");
  expect(news).not.toContain("response.text()");
  expect(news).toMatch(/readCappedText\(response, MAX_FEED_BYTES\)/);
  const discover = read("app", "api", "news", "discover", "route.ts");
  expect(discover).toMatch(/readCappedText\(response, MAX_BYTES\)/);
  expect(discover).not.toContain("async function readCapped(");
  const article = read("app", "api", "news", "article", "route.ts");
  expect(article).not.toMatch(/new TextDecoder\(\)\.decode/);
  expect(article).toMatch(/decodeBody\(Buffer\.concat\(chunks\), response\.headers\.get\("content-type"\)\)/);
});
