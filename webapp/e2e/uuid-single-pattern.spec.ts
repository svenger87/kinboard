import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { UUID_RE, isUuid } from "../src/lib/uuid";

/**
 * One row-id check for the whole app: lib/uuid.ts. The same anchored pattern
 * had been written out in twenty files, one of them case-sensitive, one of
 * them `[0-9a-f-]{36}` (any 36 hex digits and dashes in any order), so "is
 * this an id" meant slightly different things depending on the route.
 *
 * The one exception is a search pattern, not a check: backup/remap-json.ts
 * finds ids inside free text, so it is unanchored and global on purpose.
 */

const SRC = join(__dirname, "..", "src");
const ALLOWED = new Set(["lib/uuid.ts", "lib/backup/remap-json.ts"]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

// An 8-4-4-4-12 hex pattern in any spelling (a-f, a-fA-F, \da-f), or the
// loose 36-character form.
const HAND_ROLLED = /\[(?:0-9a-f|0-9a-fA-F|\\da-f)\]\{8\}-|\[0-9a-f-\]\{36\}/;

test.describe("the UUID check", () => {
  test("lives in lib/uuid.ts only", () => {
    const copies = sourceFiles(SRC)
      .map((path) => relative(SRC, path).split("\\").join("/"))
      .filter((rel) => !ALLOWED.has(rel))
      .filter((rel) => HAND_ROLLED.test(readFileSync(join(SRC, rel), "utf8")));
    expect(copies).toEqual([]);
  });

  test("accepts any case and rejects anything that is not the canonical shape", () => {
    expect(isUuid("29b63c67-59c2-4bda-aeee-2e89915b4a01")).toBe(true);
    expect(isUuid("29B63C67-59C2-4BDA-AEEE-2E89915B4A01")).toBe(true);
    // Not only v4: ids from other generators are still row ids.
    expect(isUuid("00000000-0000-0000-0000-000000000000")).toBe(true);
    for (const bad of [
      "",
      "29b63c67-59c2-4bda-aeee-2e89915b4a0",
      "29b63c6759c24bdaaeee2e89915b4a01",
      "------------------------------------",
      "29b63c67-59c2-4bda-aeee-2e89915b4a01\n",
      " 29b63c67-59c2-4bda-aeee-2e89915b4a01",
      "../../29b63c67-59c2-4bda-aeee-2e8991",
      "g9b63c67-59c2-4bda-aeee-2e89915b4a01",
    ]) {
      expect(isUuid(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(isUuid(undefined)).toBe(false);
    expect(isUuid(42)).toBe(false);
    expect(UUID_RE.flags).toBe("i");
  });
});
