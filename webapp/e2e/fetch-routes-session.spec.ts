import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { POST as recipeImport } from "../src/app/api/recipes/import/route";
import { POST as newsDiscover } from "../src/app/api/news/discover/route";
import { GET as newsGet } from "../src/app/api/news/route";

/**
 * Routes that make the server fetch something answer only a signed-in device.
 *
 * Recipe import and feed discovery take a URL from the request body and fetch
 * it; without a session, anyone who could reach the server could have it
 * fetch on their behalf. The news route fetches the family's own feeds, which
 * it used to look up by a family id from the query string.
 *
 * Every request below would otherwise have been answered: the recipe and feed
 * URLs are ones the routes refuse with a 400 / an `ok: false` reply, so a
 * route that checked the address before the session would show up here as
 * something other than 401 — without the test ever touching the network.
 */

const post = (path: string, body: unknown) =>
  new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("recipe import answers 401 without a session", async () => {
  const res = await recipeImport(post("/api/recipes/import", { url: "http://127.0.0.1:9/recipe" }));
  expect(res.status).toBe(401);
});

test("recipe import answers 401 without a session even for a public URL", async () => {
  const res = await recipeImport(post("/api/recipes/import", { url: "https://example.invalid/recipe" }));
  expect(res.status).toBe(401);
});

test("feed discovery answers 401 without a session", async () => {
  const res = await newsDiscover(post("/api/news/discover", { url: "http://127.0.0.1:9/feed" }));
  expect(res.status).toBe(401);
});

test("feed discovery answers 401 without a session even for a public URL", async () => {
  const res = await newsDiscover(post("/api/news/discover", { url: "https://example.invalid/feed" }));
  expect(res.status).toBe(401);
});

test("the news route answers 401 without a session", async () => {
  const res = await newsGet(
    new NextRequest("http://localhost/api/news?sources=custom:1&family_id=00000000-0000-0000-0000-000000000000"),
  );
  expect(res.status).toBe(401);
});
