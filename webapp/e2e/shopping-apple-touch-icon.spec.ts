import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";

/**
 * iOS takes the apple-touch-icon as a square, rounds its corners itself and
 * fills every transparent pixel with black. The shopping app pointed at
 * icon-shopping-192.png, whose corners are already rounded and transparent,
 * so its home-screen icon sat on black corners. Its own apple icon is a full
 * square tile, opaque everywhere, like the main app's. No stack needed.
 */
const ICON = "public/icons/apple-touch-icon-shopping.png";

test("the shopping layout gives iOS its own 180px apple-touch icon", () => {
  const layout = readFileSync(join(process.cwd(), "src/app/einkaufen/layout.tsx"), "utf8");
  const apple = layout.slice(layout.indexOf("apple: ["), layout.indexOf("],", layout.indexOf("apple: [")));
  expect(apple).toContain('{ url: "/icons/apple-touch-icon-shopping.png", sizes: "180x180", type: "image/png" }');
  expect(apple).not.toContain("icon-shopping-192");
});

test("the shopping apple-touch icon is 180x180 and has no transparent pixel", async () => {
  const { data, info } = await sharp(join(process.cwd(), ICON)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  expect([info.width, info.height]).toEqual([180, 180]);
  let translucent = 0;
  for (let i = 3; i < data.length; i += info.channels) if (data[i] !== 255) translucent++;
  expect(translucent).toBe(0);
  // The corners are the brand's Moor (#1F4D46), not black or white.
  expect([...data.subarray(0, 3)]).toEqual([0x1f, 0x4d, 0x46]);
});
