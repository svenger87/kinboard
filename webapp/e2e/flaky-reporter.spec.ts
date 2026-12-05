import { expect, test } from "@playwright/test";
import { commandData, commandProperty, markdownCell } from "./flaky-reporter";

// A test title is arbitrary text: it must not break the job summary's table
// or end the `::warning` workflow command early.
const TITLE = "a \\| b | c\nnext\r\nline 100%: x, y";

test("a title with a backslash, a pipe and line breaks stays one table cell", () => {
  const cell = markdownCell(TITLE);
  expect(cell).toBe("a \\\\\\| b \\| c next line 100%: x, y");
  expect(cell).not.toMatch(/[\r\n]/);
  // Every pipe left is escaped by an odd run of backslashes: none splits the row.
  for (const m of cell.matchAll(/(\\*)\|/g)) expect(m[1].length % 2, cell).toBe(1);
  expect(markdownCell("plain")).toBe("plain");
});

test("workflow command data and properties are escaped in one pass, % first by construction", () => {
  expect(commandData(TITLE)).toBe("a \\| b | c%0Anext%0D%0Aline 100%25: x, y");
  expect(commandData("%0A")).toBe("%250A"); // an escape sequence in the title is not decoded
  expect(commandProperty("webapp/e2e/a:b,c%.spec.ts")).toBe("webapp/e2e/a%3Ab%2Cc%25.spec.ts");
  expect(commandProperty(TITLE)).not.toMatch(/[\r\n:,]/);
});
