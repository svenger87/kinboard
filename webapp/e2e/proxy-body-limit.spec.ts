import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_PHOTO_BYTES } from "../src/lib/photo-upload-rules";

/*
 * proxy.ts runs in front of every API route, and Next buffers a request body
 * for it only up to `experimental.proxyClientMaxBodySize` (10 MB unless set).
 * A longer body is cut off without an error, so the route sees broken JSON or
 * a broken form instead of a body that is too large (#636: a 12 MB backup
 * failed to restore as "Backup file is not valid JSON"). The limit has to stay
 * above every body a route accepts.
 */

const webapp = join(__dirname, "..");
const MULTIPART_ROOM = 64 * 1024; // boundary and part headers around a file

async function proxyLimit(): Promise<number | undefined> {
  const mod = await import(join(webapp, "next.config.mjs"));
  return mod.default?.experimental?.proxyClientMaxBodySize;
}

function importLimit(): number {
  const src = readFileSync(join(webapp, "src/app/api/import/route.ts"), "utf8");
  const m = src.match(/const MAX_BYTES = (\d+) \* 1024 \* 1024;/);
  if (!m) throw new Error("MAX_BYTES not found in /api/import; update this spec");
  return Number(m[1]) * 1024 * 1024;
}

test("the proxy lets through every body a route accepts", async () => {
  const limit = await proxyLimit();
  expect(typeof limit, "proxyClientMaxBodySize must be set explicitly (10 MB default)").toBe("number");
  // A backup restore (/api/import), read as raw JSON.
  expect(limit!).toBeGreaterThanOrEqual(importLimit());
  // A photo (/api/photos/upload), sent as multipart form data.
  expect(limit!).toBeGreaterThanOrEqual(MAX_PHOTO_BYTES + MULTIPART_ROOM);
});
