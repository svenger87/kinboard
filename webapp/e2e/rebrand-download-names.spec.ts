import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Files people save carry the product's name, and so does the format id
 * inside the export: "tiedenwerk-export". Every export made before the rename
 * says "kinboard-export", and the import keeps accepting it until 2.0, so a
 * family's saved backups still restore. No stack needed.
 */
const read = (file: string) => readFileSync(join(process.cwd(), file), "utf8");

test("the backup downloads as tiedenwerk-backup-<date>.zip, its document alone as tiedenwerk-export-<date>.json", () => {
  expect(read("src/app/settings/page.tsx")).toContain(
    'a.download = `tiedenwerk-backup-${format(new Date(), "yyyy-MM-dd")}.zip`;',
  );
  expect(read("src/app/api/export/archive/route.ts")).toContain('filename="tiedenwerk-backup-${doc.exported_at.slice(0, 10)}.zip"');
  const route = read("src/app/api/export/route.ts");
  expect(route).toContain('filename="tiedenwerk-export-${filenameDate}.json"');
  expect(route).not.toMatch(/filename="kinboard/);
});

test("the export writes the new format id, and the import accepts it and the old one", () => {
  const exported = read("src/app/api/export/route.ts");
  expect(exported).toContain('format: "tiedenwerk-export",');
  expect(exported).not.toContain('format: "kinboard-export"');
  const imported = read("src/app/api/import/route.ts");
  const formats = /const SUPPORTED_FORMATS = (\[[^\]]*\]);/.exec(imported)?.[1];
  expect(formats, "the import's list of formats").toBeDefined();
  expect(JSON.parse(formats!)).toEqual(["tiedenwerk-export", "kinboard-export"]);
  expect(imported).toContain("!SUPPORTED_FORMATS.includes(body.format)");
});

test("the calendar feed is served as tiedenwerk.ics", () => {
  const feed = read("src/app/api/calendar/feed/route.ts");
  expect(feed).toContain('"Content-Disposition": "inline; filename=tiedenwerk.ics"');
  expect(feed).not.toContain("kinboard.ics");
});
