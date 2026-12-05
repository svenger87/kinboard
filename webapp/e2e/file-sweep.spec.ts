import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { isReferenced, referenceSet } from "../src/lib/files/references";
import {
  BASELINE_FILE,
  SWEEP_GRACE_MS,
  claimStoredFile,
  listStoredFiles,
  removeStoredFile,
  sweepStoredFiles,
} from "../src/lib/files/sweep";

/**
 * The stored-file sweep (#705): which files rows still name, and what may be
 * removed. Everything here runs on a throwaway files folder; the database's
 * side (migrations/122_stored_file_references.sql) is file-sweep-db.spec.ts.
 */

const LATER = Date.now() + 2 * SWEEP_GRACE_MS;

let root: string;
test.beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "file-sweep-"));
});
test.afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(bucket: string, key: string): string {
  const file = path.join(root, bucket, ...key.split("/"));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "x");
  return file;
}

const refs = (list: string[]) => referenceSet(list)!;

test.describe("references", () => {
  test("a file named exactly, or URL-encoded, is referenced; another is not", () => {
    const r = refs(["recipe-images/fam/1-a.webp", "family-photos/fam/a%20b.jpg"]);
    expect(isReferenced("recipe-images", "fam/1-a.webp", r)).toBe(true);
    expect(isReferenced("family-photos", "fam/a b.jpg", r)).toBe(true);
    expect(isReferenced("recipe-images", "fam/1-b.webp", r)).toBe(false);
    // Same key, other bucket: not the same file.
    expect(isReferenced("goal-images", "fam/1-a.webp", r)).toBe(false);
  });

  test("a URL the database cut short still protects the file it starts", () => {
    const r = refs(["recipe-images/fam/odd"]);
    expect(isReferenced("recipe-images", "fam/odd(1).webp", r)).toBe(true);
    // The bucket alone protects nothing by accident of a prefix check.
    expect(isReferenced("recipe-images", "fam/other.webp", refs(["recipe-images/"]))).toBe(false);
  });

  test("an answer that is not a list of strings is no answer", () => {
    expect(referenceSet(null)).toBeNull();
    expect(referenceSet({ refs: [] })).toBeNull();
    expect(referenceSet(["a/b", 3])).toBeNull();
    expect(referenceSet([])!.size).toBe(0);
  });
});

test.describe("listing", () => {
  test("only files under a family's folder in the app's buckets", () => {
    const fam = randomUUID();
    put("recipe-images", `${fam}/a.webp`);
    put("family-photos", `${fam}/nested/p.jpg`);
    put("recipe-images", "top-level.webp");
    put("recipe-images", "not-a-family/x.webp");
    put("some-other-folder", `${fam}/x.webp`);
    put(".staging", `${fam}/x.webp`);
    return listStoredFiles(root).then((files) => {
      expect(files.map((f) => `${f.bucket}/${f.key}`).sort()).toEqual([
        `family-photos/${fam}/nested/p.jpg`,
        `recipe-images/${fam}/a.webp`,
      ]);
    });
  });

  test("symbolic links are neither followed nor listed", async () => {
    const fam = randomUUID();
    const outside = mkdtempSync(path.join(tmpdir(), "file-sweep-outside-"));
    try {
      writeFileSync(path.join(outside, "secret.txt"), "keep me");
      mkdirSync(path.join(root, "recipe-images", fam), { recursive: true });
      symlinkSync(path.join(outside, "secret.txt"), path.join(root, "recipe-images", fam, "link.webp"));
      symlinkSync(outside, path.join(root, "recipe-images", fam, "dir"));
      symlinkSync(outside, path.join(root, "goal-images"));
      const other = randomUUID();
      mkdirSync(path.join(root, "device-images"), { recursive: true });
      symlinkSync(outside, path.join(root, "device-images", other));
      expect(await listStoredFiles(root)).toEqual([]);

      // And the sweep, given nothing referenced, leaves the target alone.
      writeFileSync(path.join(root, BASELINE_FILE), JSON.stringify({ files: [] }));
      await sweepStoredFiles({ root, fetchReferences: async () => [], now: LATER });
      expect(readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("keep me");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("a family id that is not one is refused", async () => {
    await expect(listStoredFiles(root, "..")).rejects.toThrow(/not a family id/);
    await expect(listStoredFiles(root, "../etc")).rejects.toThrow(/not a family id/);
  });
});

test.describe("removing one file", () => {
  test("refuses a name that is not the file its bucket and key point at", async () => {
    const fam = randomUUID();
    const file = put("recipe-images", `${fam}/a.webp`);
    expect(await removeStoredFile({ bucket: "recipe-images", key: `${fam}/../${fam}/a.webp`, file }, root)).toBe("kept");
    expect(await removeStoredFile({ bucket: "recipe-images", key: `${fam}/b.webp`, file }, root)).toBe("kept");
    expect(existsSync(file)).toBe(true);
  });

  test("refuses a link put where the file was", async () => {
    const fam = randomUUID();
    const target = put("recipe-images", `${fam}/target.webp`);
    const file = path.join(root, "recipe-images", fam, "a.webp");
    symlinkSync(target, file);
    expect(await removeStoredFile({ bucket: "recipe-images", key: `${fam}/a.webp`, file }, root)).toBe("kept");
    expect(existsSync(target)).toBe(true);
  });

  test("leaves a file changed within the grace period", async () => {
    const fam = randomUUID();
    const file = put("recipe-images", `${fam}/a.webp`);
    const f = { bucket: "recipe-images" as const, key: `${fam}/a.webp`, file };
    expect(await removeStoredFile(f, root, Date.now() - SWEEP_GRACE_MS)).toBe("recent");
    expect(await removeStoredFile(f, root, LATER - SWEEP_GRACE_MS)).toBe("removed");
    expect(await removeStoredFile(f, root, LATER - SWEEP_GRACE_MS)).toBe("gone");
  });

  test("claiming a file moves its ctime but not its mtime", async () => {
    const fam = randomUUID();
    const file = put("shopping-images", `${fam}/a.webp`);
    const before = statSync(file);
    await new Promise((r) => setTimeout(r, 20));
    expect(await claimStoredFile("shopping-images", `${fam}/a.webp`, root)).toBe(true);
    const after = statSync(file);
    // To the millisecond the storage route's ETag uses.
    expect(Math.floor(after.mtimeMs)).toBe(Math.floor(before.mtimeMs));
    expect(after.ctimeMs).toBeGreaterThan(before.ctimeMs);
    expect(await claimStoredFile("shopping-images", `${fam}/gone.webp`, root)).toBe(false);
    expect(await claimStoredFile("shopping-images", `${fam}/../x`, root)).toBe(false);
  });
});

test.describe("the nightly sweep", () => {
  test("first run records what was orphaned before and removes nothing; later runs leave those", async () => {
    const fam = randomUUID();
    const old = put("recipe-images", `${fam}/old.webp`);
    const live = put("recipe-images", `${fam}/live.webp`);
    const live2 = put("shopping-images", `${fam}/live.webp`);
    const referenced = [`recipe-images/${fam}/live.webp`, `shopping-images/${fam}/live.webp`];

    const first = await sweepStoredFiles({ root, fetchReferences: async () => referenced, now: LATER });
    expect(first).toMatchObject({ firstRun: true, removed: 0, fromBefore: 1, files: 3 });
    expect(JSON.parse(readFileSync(path.join(root, BASELINE_FILE), "utf8")).files).toEqual([`recipe-images/${fam}/old.webp`]);

    // The shopping item goes: its picture is a new orphan; the old one stays.
    const second = await sweepStoredFiles({ root, fetchReferences: async () => referenced.slice(0, 1), now: LATER });
    expect(second).toMatchObject({ firstRun: false, removed: 1, fromBefore: 1 });
    expect([existsSync(old), existsSync(live), existsSync(live2)]).toEqual([true, true, false]);

    // Safe to run again: nothing more to do.
    const third = await sweepStoredFiles({ root, fetchReferences: async () => referenced.slice(0, 1), now: LATER });
    expect(third).toMatchObject({ removed: 0, fromBefore: 1 });
  });

  test("a recorded orphan that a row names again is a new orphan once it is let go", async () => {
    const fam = randomUUID();
    const file = put("recipe-images", `${fam}/a.webp`);
    const name = `recipe-images/${fam}/a.webp`;
    await sweepStoredFiles({ root, fetchReferences: async () => [], now: LATER });
    await sweepStoredFiles({ root, fetchReferences: async () => [name], now: LATER });
    expect(JSON.parse(readFileSync(path.join(root, BASELINE_FILE), "utf8")).files).toEqual([]);
    expect(await sweepStoredFiles({ root, fetchReferences: async () => [], now: LATER })).toMatchObject({ removed: 1 });
    expect(existsSync(file)).toBe(false);
  });

  test("a new upload whose row is not written yet is left for the grace period", async () => {
    writeFileSync(path.join(root, BASELINE_FILE), JSON.stringify({ files: [] }));
    const fam = randomUUID();
    const file = put("recipe-images", `${fam}/new.webp`);
    expect(await sweepStoredFiles({ root, fetchReferences: async () => [] })).toMatchObject({ removed: 0, recent: 1 });
    expect(existsSync(file)).toBe(true);
  });

  test("removes nothing when the database gives no usable answer", async () => {
    writeFileSync(path.join(root, BASELINE_FILE), JSON.stringify({ files: [] }));
    const fam = randomUUID();
    const file = put("recipe-images", `${fam}/a.webp`);
    await expect(sweepStoredFiles({ root, fetchReferences: async () => null, now: LATER })).rejects.toThrow(/nothing removed/);
    await expect(sweepStoredFiles({ root, fetchReferences: async () => { throw new Error("db down"); }, now: LATER })).rejects.toThrow(/db down/);
    expect(existsSync(file)).toBe(true);
  });

  test("removes nothing when the record of earlier orphans cannot be read", async () => {
    writeFileSync(path.join(root, BASELINE_FILE), "{ not json");
    const fam = randomUUID();
    const file = put("recipe-images", `${fam}/a.webp`);
    await expect(sweepStoredFiles({ root, fetchReferences: async () => [], now: LATER })).rejects.toThrow();
    expect(existsSync(file)).toBe(true);
  });
});
