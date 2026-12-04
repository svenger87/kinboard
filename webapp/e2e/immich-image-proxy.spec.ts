import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { GET as imageGet } from "../src/app/api/immich/image/route";
import { STUB_FAMILY, routeDbAnswer, rows, stubCookie, installRouteDbStub } from "./helpers/route-db-stub";

/**
 * /api/immich/image passes a photo from the family's Immich through to a
 * signed-in screen. Three things about the answer:
 *
 * - It depends on the session cookie, so it must not be stored by a shared
 *   cache (a reverse proxy, a CDN) and handed to someone else: `private`.
 * - `size=original` is the full-size file. It used to be read into memory
 *   whole before a byte went out; it is passed through as it arrives now.
 * - Only a picture is passed on under this server's address.
 *
 * Runs in process against a stand-in database and a stand-in Immich.
 */

installRouteDbStub();

const IMMICH = "http://immich.image-proxy.invalid";
const ASSET = "0b6f8a3e-2a4c-4d7e-9f10-123456789abc";
const realFetch = globalThis.fetch;
let answer: () => Response;
let asked: string[] = [];

test.beforeEach(() => {
  asked = [];
  rows.settings.push({ family_id: STUB_FAMILY, key: "immich", value: { url: IMMICH, api_key: "immich-key" } });
  answer = () => new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { status: 200, headers: { "content-type": "image/jpeg" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const db = routeDbAnswer(input, init);
    if (db) return db;
    asked.push(String(input instanceof Request ? input.url : input));
    return answer();
  }) as typeof fetch;
});

test.afterEach(() => {
  globalThis.fetch = realFetch;
});

const image = (size: string) =>
  imageGet(
    new NextRequest(`http://localhost/api/immich/image?family_id=${STUB_FAMILY}&asset_id=${ASSET}&size=${size}`, {
      headers: { cookie: stubCookie },
    }),
  );

test("a picture is answered privately, never for shared caches", async () => {
  const res = await image("preview");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/jpeg");
  const cc = res.headers.get("cache-control") ?? "";
  expect(cc).toContain("private");
  expect(cc).not.toContain("public");
  expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
  expect(asked).toEqual([`${IMMICH}/api/assets/${ASSET}/thumbnail?size=preview`]);
});

test("an original is passed through as it arrives, not read whole first", async () => {
  // An original that sends its first chunk and then nothing more for now.
  // Buffering it would wait for the end that has not come; passing it
  // through answers at once with the first chunk readable.
  let more!: ReadableStreamDefaultController<Uint8Array>;
  answer = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          more = c;
          c.enqueue(new Uint8Array([1, 2, 3]));
        },
      }),
      { status: 200, headers: { "content-type": "image/heic" } },
    );
  const res = await Promise.race([
    image("original"),
    new Promise<"buffered">((r) => setTimeout(() => r("buffered"), 2_000)),
  ]);
  expect(res).not.toBe("buffered");
  const response = res as Response;
  expect(response.status).toBe(200);
  expect(asked).toEqual([`${IMMICH}/api/assets/${ASSET}/original`]);
  const reader = response.body!.getReader();
  expect((await reader.read()).value).toEqual(new Uint8Array([1, 2, 3]));
  more.close();
  await reader.cancel();
});

for (const type of ["text/html; charset=utf-8", "video/mp4", "image/svg+xml", "application/json", ""]) {
  test(`an answer of type ${JSON.stringify(type)} is not passed on`, async () => {
    answer = () => new Response("<html><script>x()</script></html>", { status: 200, headers: type ? { "content-type": type } : {} });
    const res = await image("original");
    expect(res.status).toBe(502);
    expect(res.headers.get("content-type") ?? "").toContain("application/json");
  });
}
