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
  const loader = hook.slice(hook.indexOf("const loadPhotoBlob"));
  expect(loader.slice(0, 900)).toContain("await decodeBlobImage(blobUrl)");
  // Its measured shape is returned with it, and travels with the photo.
  expect(loader.slice(0, 900)).toContain("aspect: aspectOf(decoded.width, decoded.height)");
});

test("every load goes through the shared cache, which keeps the shape", () => {
  expect(hook).toContain("new PhotoBlobCache<ScreensaverPhoto>(loadPhotoBlob");
  expect(hook).not.toMatch(/loadPhotoBlob\(/);
  expect((hook.match(/cache\.ensure\(photo\)/g) ?? []).length).toBe(3);
});

test("a layer's aspect answers from the remembered shape when the source is silent", () => {
  const aspect = hook.slice(hook.indexOf("function loadedAspect"));
  expect(aspect.slice(0, 400)).toContain("?? loaded.measuredAspect");
});
