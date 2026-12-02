import { test, expect } from "@playwright/test";
import { hasServiceKey } from "./helpers/service-key";
import { NextRequest } from "next/server";
import { createAdminClient } from "../src/lib/db/server";
import { SESSION_COOKIE } from "../src/lib/session";
import { POST as createFamily } from "../src/app/api/session/create/route";
import { GET as newsGet } from "../src/app/api/news/route";

/**
 * /api/news resolves a family's own feeds for the family of the session, not
 * for a family id the request names.
 *
 * Two throwaway families, A and B, each with one custom feed. The feeds are
 * served by a stub in place of the network, so the items in a reply say
 * whose feed was read. Needs a stack (KINBOARD_SERVICE_ROLE_KEY and
 * POSTGREST_URL, e.g. kbfresh on :3010 with `webapp/.env.local` exported);
 * skipped without one. Every family it makes is deleted again (devices,
 * sessions and settings cascade), and devices named `claude-news-*` are
 * swept by hardware id too.
 */

const HAS_STACK =
  hasServiceKey() && !!(process.env.POSTGREST_URL || process.env.SUPABASE_URL);
test.skip(!HAS_STACK, "needs KINBOARD_SERVICE_ROLE_KEY and POSTGREST_URL for a running stack");
test.describe.configure({ mode: "serial" });

const STAMP = Date.now();
const FEED_HOST = "https://feeds.news-session.invalid";

interface Fam {
  id: string;
  cookie: string;
  feedId: string;
}
const made: string[] = [];
let A: Fam;
let B: Fam;
let db: any;
const realFetch = globalThis.fetch;

function req(path: string, cookie?: string): NextRequest {
  return new NextRequest(`http://localhost:3000${path}`, {
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": `10.97.${Math.floor(Math.random() * 250)}.1`,
      ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}),
    },
  });
}

async function family(tag: string): Promise<Fam> {
  const name = `claude-news-${tag}-${STAMP}`;
  const res = await createFamily(
    new NextRequest("http://localhost:3000/api/session/create", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": `10.97.${Math.floor(Math.random() * 250)}.2` },
      body: JSON.stringify({ familyName: name, deviceName: name, hardwareId: name }),
    }),
  );
  const json = await res.json();
  if (json.family?.id) made.push(json.family.id);
  expect(res.status, JSON.stringify(json)).toBe(200);
  const cookie = res.cookies.get(SESSION_COOKIE)?.value;
  expect(cookie).toBeTruthy();

  const feedId = `custom:${tag}-${STAMP}`;
  const { error } = await db.from("settings").insert({
    family_id: json.family.id,
    key: "news_custom_feeds",
    value: [{ id: feedId, url: `${FEED_HOST}/${tag}.xml`, name: `Feed ${tag}` }],
  });
  expect(error).toBeNull();
  return { id: json.family.id, cookie: cookie!, feedId };
}

test.beforeAll(async () => {
  db = createAdminClient();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (new URL(url).origin !== FEED_HOST) return realFetch(input, init);
    const tag = new URL(url).pathname.replace(/^\/|\.xml$/g, "");
    return new Response(
      `<rss version="2.0"><channel><title>${tag}</title>` +
        `<item><title>headline-${tag}</title><link>${FEED_HOST}/${tag}/1</link></item>` +
        `</channel></rss>`,
      { headers: { "content-type": "application/rss+xml" } },
    );
  }) as typeof fetch;

  A = await family("a");
  B = await family("b");
});

test.afterAll(async () => {
  globalThis.fetch = realFetch;
  if (!db) return;
  try {
    if (made.length) await db.from("families").delete().in("id", made);
    await db.from("families").delete().like("name", "claude-news-%");
  } finally {
    await db.from("devices").delete().like("hardware_id", "claude-news-%");
  }
});

async function titles(res: Response): Promise<string[]> {
  const body = await res.json();
  return (body.news as Array<{ title: string }>).map((n) => n.title);
}

test("without a family_id, the session's own feeds are read", async () => {
  const res = await newsGet(req(`/api/news?sources=${encodeURIComponent(A.feedId)}`, A.cookie));
  expect(res.status).toBe(200);
  expect(await titles(res)).toEqual(["headline-a"]);
});

test("another family's id in the request is refused, not followed", async () => {
  const res = await newsGet(
    req(`/api/news?sources=${encodeURIComponent(B.feedId)}&family_id=${B.id}`, A.cookie),
  );
  expect(res.status).toBe(401);
});

test("the session's own id in the request is accepted", async () => {
  const res = await newsGet(
    req(`/api/news?sources=${encodeURIComponent(A.feedId)}&family_id=${A.id}`, A.cookie),
  );
  expect(res.status).toBe(200);
  expect(await titles(res)).toEqual(["headline-a"]);
});

test("asking for another family's feed id by name reads nothing of it", async () => {
  // B's custom id does not resolve in A's family and is dropped like any
  // unknown id; A's own feed beside it keeps the reply off the default
  // catalogue (and off the network).
  const res = await newsGet(
    req(`/api/news?sources=${encodeURIComponent(`${A.feedId},${B.feedId}`)}`, A.cookie),
  );
  expect(res.status).toBe(200);
  expect(await titles(res)).toEqual(["headline-a"]);
});
