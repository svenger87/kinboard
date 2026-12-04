import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Deleting an uploaded photo removes the file for good — there is no recycle
 * bin for photos. The bin on each thumbnail in Settings → Photos used to
 * delete on one tap, and was a 22 px button shown only on hover, which a
 * touch screen never has. Source guards for the card.
 */

const card = readFileSync(join(__dirname, "../src/app/settings/photos/upload-section.tsx"), "utf8");
const grid = card.slice(card.indexOf("photos.map((photo)"), card.indexOf("const STATUS_ICON"));

test("the bin asks first, through the shared destructive confirmation", () => {
  expect(card).toContain('import { ConfirmDestructive } from "@/components/confirm-destructive";');
  const confirm = grid.slice(grid.indexOf("<ConfirmDestructive"));
  expect(confirm).toContain('title={t("deleteConfirmTitle")}');
  expect(confirm).toContain('description={t("deleteConfirmBody")}');
  // The delete runs from the dialog's confirm, not from the button itself.
  expect(confirm.indexOf("remove.mutate(")).toBeGreaterThan(confirm.indexOf("onConfirm"));
  expect(confirm.indexOf("remove.mutate(")).toBeLessThan(confirm.indexOf("<button"));
  const button = grid.slice(grid.indexOf("<button"), grid.indexOf("</button>"));
  expect(button).not.toContain("onClick");
});

test("the bin is always visible and at least 44 px", () => {
  const button = grid.slice(grid.indexOf("<button"), grid.indexOf("</button>"));
  expect(button).not.toMatch(/opacity-0|group-hover:/);
  expect(button).toMatch(/\bsize-11\b/);
});

test("the confirmation is in every language", () => {
  for (const lang of ["en", "de", "fr", "zh"]) {
    const bundle = JSON.parse(readFileSync(join(__dirname, "../messages", `${lang}.json`), "utf8"));
    const upload = bundle.settings.photos.upload;
    expect(upload.deleteConfirmTitle, lang).toBeTruthy();
    expect(upload.deleteConfirmBody, lang).toBeTruthy();
  }
});
