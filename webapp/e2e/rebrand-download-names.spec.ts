import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Files people save carry the product's name; the format id inside the export
 * does not change, because the import checks it and every export already made
 * says "kinboard-export". No stack needed.
 */
const read = (file: string) => readFileSync(join(process.cwd(), file), "utf8");

test("the export downloads as tiedenwerk-export-<date>.json", () => {
  expect(read("src/app/settings/page.tsx")).toContain(
    'a.download = `tiedenwerk-export-${format(new Date(), "yyyy-MM-dd")}.json`;',
  );
  const route = read("src/app/api/export/route.ts");
  expect(route).toContain('filename="tiedenwerk-export-${filenameDate}.json"');
  expect(route).not.toMatch(/filename="kinboard/);
});

test("the export keeps its format id, and the import still accepts it", () => {
  expect(read("src/app/api/export/route.ts")).toContain('format: "kinboard-export",');
  expect(read("src/app/api/import/route.ts")).toContain('body.format !== "kinboard-export"');
});

test("the calendar feed is served as tiedenwerk.ics", () => {
  const feed = read("src/app/api/calendar/feed/route.ts");
  expect(feed).toContain('"Content-Disposition": "inline; filename=tiedenwerk.ics"');
  expect(feed).not.toContain("kinboard.ics");
});
