import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AIO_MARKER_VARIABLE, IMAGE_MARKER_LINE, legacyImageKind, legacyImageNotice } from "../src/lib/image-name";

/**
 * The image-name note must not keep telling someone to "change one line" after
 * they have. Both names are the same image, so the server only knows it was
 * started from the new one by the marker our compose file sets; an own compose
 * file that switched its image line still lacks it. The note and UPGRADING.md
 * therefore name that line, and it has to be the very line compose sets and
 * lib/image-name.ts reads. Found in the launch rehearsal (path c, own compose).
 *
 * No stack needed: reads the sources and calls the decision directly.
 */
const read = (file: string) => readFileSync(join(process.cwd(), file), "utf8");
const LOCALES = ["en", "de", "fr", "zh"];

test("the marker the note teaches is the line our compose file sets, and it ends the note", () => {
  expect(IMAGE_MARKER_LINE).toBe("TIEDENWERK_IMAGE: tiedenwerk");
  const compose = read("docker/docker-compose.yml");
  expect(compose).toMatch(new RegExp(`^\\s+${IMAGE_MARKER_LINE}$`, "m"));
  const [key, value] = IMAGE_MARKER_LINE.split(": ");
  expect(legacyImageNotice({ NODE_ENV: "production" })).toBe(true);
  expect(legacyImageNotice({ NODE_ENV: "production", [key]: value })).toBe(false);
});

test("the note shows the marker line next to the image line, with words for someone who already switched", () => {
  const src = read("src/components/settings/legacy-image-notice.tsx");
  expect(src).toContain('data-testid="legacy-image-notice-marker"');
  expect(src).toContain("aio ? AIO_MARKER_VARIABLE : IMAGE_MARKER_LINE");
  expect(src).toContain('t(aio ? "aioAlreadySwitched" : "alreadySwitched")');
  for (const locale of LOCALES) {
    const messages = JSON.parse(read(`messages/${locale}.json`));
    const copy = messages.settings.legacyImage.alreadySwitched;
    expect(typeof copy, `${locale}: settings.legacyImage.alreadySwitched`).toBe("string");
    expect(copy.length, locale).toBeGreaterThan(20);
  }
});

test("UPGRADING.md does not promise that switching the image line ends the note", () => {
  const upgrading = read("../UPGRADING.md");
  const section = upgrading.slice(upgrading.indexOf("### Your own compose file"), upgrading.indexOf("### Settings with the old name"));
  expect(section).not.toMatch(/Until you\s+switch, Settings shows/);
  expect(section).toContain(IMAGE_MARKER_LINE);
});

test("the all-in-one note's variable is the marker the decision reads, and every language has its words", () => {
  const [key, value] = AIO_MARKER_VARIABLE.split("=");
  expect(legacyImageKind({ NODE_ENV: "production", KINBOARD_AIO: "1" })).toBe("aio");
  expect(legacyImageKind({ NODE_ENV: "production", KINBOARD_AIO: "1", [key]: value })).toBeNull();
  // The image is published under both names: it must not set the marker itself.
  const dockerfile = read("image/aio/Dockerfile");
  expect(dockerfile).not.toMatch(/TIEDENWERK_IMAGE/);
  for (const locale of LOCALES) {
    const copy = JSON.parse(read(`messages/${locale}.json`)).settings.legacyImage;
    for (const k of ["aioBody", "aioAlreadySwitched"]) {
      expect(typeof copy[k], `${locale}: settings.legacyImage.${k}`).toBe("string");
      // Never the compose file's words: there is no compose file.
      expect(copy[k], `${locale}: ${k}`).not.toMatch(/compose/i);
    }
    expect(copy.aioBody, locale).toContain("kinboard-aio");
  }
  const upgrading = read("../UPGRADING.md");
  const section = upgrading.slice(upgrading.indexOf("### The all-in-one container"), upgrading.indexOf("### Settings with the old name"));
  expect(section).toContain("tiedenwerk-aio");
  expect(section).toContain(`-e ${AIO_MARKER_VARIABLE}`);
});
