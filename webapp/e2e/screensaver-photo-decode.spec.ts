import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";

/**
 * A screensaver photo reaches its layer only once it has been decoded, and
 * its shape travels with it: an undecoded layer paints nothing while the
 * crossfade runs, and a layer that measures its photo on load changes its
 * fit mid-fade (and again when it is remounted as the outgoing layer).
 * Source guards for the loader in use-screensaver-data.ts, in the style of
 * the screensaver-data guards.
 */

const hook = readFileSync("src/hooks/use-screensaver-data.ts", "utf8");

test("the loader decodes a photo before handing out its URL", () => {
  expect(hook).toContain("async function decodeBlobImage");
  const loader = hook.slice(hook.indexOf("const loadImageAsBlob"));
  expect(loader.slice(0, 1600)).toContain("await decodeBlobImage(blobUrl)");
  expect(loader.slice(0, 1600)).toContain("measuredAspects.current.set(index");
});

test("every load site passes the photo's index, so its shape is remembered", () => {
  expect(hook).toContain("loadImageAsBlob(photoUrls[initIndex], initIndex)");
  expect(hook).toContain("loadImageAsBlob(photoUrls[nextIndex], nextIndex)");
  expect(hook).toContain(
    "loadImageAsBlob(photoUrls[candidateIndex], candidateIndex)",
  );
});

test("aspectAt answers from the remembered shape when the source is silent", () => {
  const aspectAt = hook.slice(hook.indexOf("const aspectAt"));
  expect(aspectAt.slice(0, 700)).toContain("measuredAspects.current.get(index)");
});

test("remembered shapes are pruned with the blobs they belong to", () => {
  const cleanup = hook.slice(hook.indexOf("const cleanupOldBlobs"));
  expect(cleanup.slice(0, 900)).toContain("measuredAspects.current.delete(index)");
});
