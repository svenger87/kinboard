import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { isReferenced, referenceAnswer, referenceSet } from "../src/lib/files/references";
import {
  CANDIDATE_WAIT_MS,
  STATE_FILE,
  SWEEP_GRACE_MS,
  claimStoredFile,
  listStoredFiles,
  removalLimit,
  removeFamilyFiles,
  removeStoredFile,
  sweepStoredFiles,
  withFileLock,
} from "../src/lib/files/sweep";

/**
 * The stored-file sweep (#705): which files rows still name, and what may be
 * removed when. Everything here runs on a throwaway files folder; the
 * database's side (migrations/122_stored_file_references.sql) is
 * file-sweep-db.spec.ts.
 */

const HOUR = 60 * 60_000;
const LATER = Date.now() + 2 * SWEEP_GRACE_MS;
const LONG_AGO = Date.now() - 400 * 24 * HOUR;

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

/** A state recorded long ago, so files made here count as made since. */
function recordedLongAgo(candidates: Record<string, number> = {}): void {
  writeFileSync(path.join(root, STATE_FILE), JSON.stringify({
    recorded_at: new Date(LONG_AGO).toISOString(),
    candidates: Object.fromEntries(Object.entries(candidates).map(([k, t]) => [k, new Date(t).toISOString()])),
  }));
}

const answerOf = (references: string[], families = 1) => async () => ({ families, references });
const state = () => JSON.parse(readFileSync(path.join(root, STATE_FILE), "utf8"));

/** Two nightly runs, a day apart: the first writes the file down, the second may remove it. */
async function twoNights(refs: () => Promise<unknown>, start = LATER) {
  await sweepStoredFiles({ root, fetchReferences: refs, now: start });
  return sweepStoredFiles({ root, fetchReferences: refs, now: start + CANDIDATE_WAIT_MS });
}

test.describe("references", () => {
  const refs = (list: string[]) => referenceSet(list)!;

  test("a file named exactly, or URL-encoded, is referenced; another is not", () => {
    const r = refs(["recipe-images/fam/1-a.webp", "family-photos/fam/a%20b.jpg"]);
    expect(isReferenced("recipe-images", "fam/1-a.webp", r)).toBe(true);
    expect(isReferenced("family-photos", "fam/a b.jpg", r)).toBe(true);
    expect(isReferenced("recipe-images", "fam/1-b.webp", r)).toBe(false);
    expect(isReferenced("goal-images", "fam/1-a.webp", r)).toBe(false);
  });

  test("a URL cut short still protects the file it starts", () => {
    expect(isReferenced("recipe-images", "fam/odd(1).webp", refs(["recipe-images/fam/odd"]))).toBe(true);
    // The bucket alone protects nothing by accident of a prefix check.
    expect(isReferenced("recipe-images", "fam/other.webp", refs(["recipe-images/"]))).toBe(false);
  });

  test("a URL read too far still names the file, whatever followed it", () => {
    for (const tail of [".", ",", ";", ":", "!", ")", "]", "}", "`", "|", "'", '"', ">", ").", "}]", "\\n", " und dann", ",/storage/v1/object/public/recipe-images/f/b.webp}"]) {
      expect(isReferenced("recipe-images", "f/a.webp", refs([`recipe-images/f/a.webp${tail}`])), JSON.stringify(tail)).toBe(true);
    }
    // But a longer name is another file.
    expect(isReferenced("recipe-images", "f/a.webp", refs(["recipe-images/f/a.webp.bak"]))).toBe(false);
    expect(isReferenced("recipe-images", "f/a.webp", refs(["recipe-images/f/a.webpx"]))).toBe(false);
  });

  test("an answer that is not the database's is no answer", () => {
    expect(referenceSet(null)).toBeNull();
    expect(referenceSet(["a/b", 3])).toBeNull();
    expect(referenceAnswer(["a/b"])).toBeNull();
    expect(referenceAnswer({ references: [] })).toBeNull();
    expect(referenceAnswer({ families: -1, references: [] })).toBeNull();
    expect(referenceAnswer({ families: 1.5, references: [] })).toBeNull();
    expect(referenceAnswer({ families: 2, references: "x" })).toBeNull();
    expect(referenceAnswer({ families: 2, references: [] })!.families).toBe(2);
  });
});

test.describe("listing", () => {
  test("only files under a family's folder in the app's buckets", async () => {
    const fam = randomUUID();
    put("recipe-images", `${fam}/a.webp`);
    put("family-photos", `${fam}/nested/p.jpg`);
    put("recipe-images", "top-level.webp");
    put("recipe-images", "not-a-family/x.webp");
    put("some-other-folder", `${fam}/x.webp`);
    put(".staging", `${fam}/x.webp`);
    const files = await listStoredFiles(root);
    expect(files.map((f) => `${f.bucket}/${f.key}`).sort()).toEqual([
      `family-photos/${fam}/nested/p.jpg`,
      `recipe-images/${fam}/a.webp`,
    ]);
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
      mkdirSync(path.join(root, "device-images"), { recursive: true });
      symlinkSync(outside, path.join(root, "device-images", randomUUID()));
      expect(await listStoredFiles(root)).toEqual([]);

      recordedLongAgo();
      await twoNights(answerOf(["recipe-images/x/y"]));
      await removeFamilyFiles({ root, familyId: fam, fetchReferences: answerOf(["recipe-images/x/y"]) });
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

  test("a claim and a removal of the same file wait for each other", async () => {
    const fam = randomUUID();
    const file = put("shopping-images", `${fam}/a.webp`);
    await new Promise((r) => setTimeout(r, 20));
    const since = Date.now();
    await new Promise((r) => setTimeout(r, 20));
    let release!: () => void;
    const held = withFileLock(file, () => new Promise<void>((r) => (release = r)));
    const order: string[] = [];
    const claim = claimStoredFile("shopping-images", `${fam}/a.webp`, root).then(() => order.push("claim"));
    const removal = removeStoredFile({ bucket: "shopping-images", key: `${fam}/a.webp`, file }, root, since).then(() => order.push("remove"));
    await new Promise((r) => setTimeout(r, 50));
    expect(order, "both wait while the lock is held").toEqual([]);
    order.push("released");
    release();
    await Promise.all([held, claim, removal]);
    expect(order).toEqual(["released", "claim", "remove"]);
    // The claim landed first, so the removal saw a file touched just now.
    expect(existsSync(file)).toBe(true);
  });
});

test.describe("the nightly sweep", () => {
  test("a run without state only records, and records nothing while there are no files", async () => {
    expect(await sweepStoredFiles({ root, fetchReferences: answerOf([]), now: LATER })).toMatchObject({ recording: true, removed: 0 });
    expect(existsSync(path.join(root, STATE_FILE)), "an empty folder is not recorded").toBe(false);

    // The files folder arrives after that night (a server move): fresh dates.
    const fam = randomUUID();
    const late = put("family-photos", `${fam}/p.jpg`);
    expect(await sweepStoredFiles({ root, fetchReferences: answerOf(["recipe-images/x/y"]), now: LATER })).toMatchObject({ recording: true, removed: 0 });
    expect(existsSync(path.join(root, STATE_FILE))).toBe(true);
    // Recorded with the run's time: the file is older than that, and stays.
    const nights = await twoNights(answerOf(["recipe-images/x/y"]), LATER + HOUR);
    expect(nights).toMatchObject({ removed: 0, fromBefore: 1 });
    expect(existsSync(late)).toBe(true);
  });

  test("files dated before the record are left alone whenever they arrived", async () => {
    recordedLongAgo();
    const fam = randomUUID();
    const copied = put("recipe-images", `${fam}/copied-in.webp`);
    // A copy that kept its date (cp -a, rsync -a, tar) from before the record.
    const old = new Date(LONG_AGO - 24 * HOUR);
    utimesSync(copied, old, old);
    const fresh = put("recipe-images", `${fam}/fresh.webp`);
    const r = await twoNights(answerOf(["recipe-images/x/y"]));
    expect(r).toMatchObject({ removed: 1, fromBefore: 1 });
    expect([existsSync(copied), existsSync(fresh)]).toEqual([true, false]);
  });

  test("an unreferenced file is written down first and removed only a day later", async () => {
    recordedLongAgo();
    const fam = randomUUID();
    const file = put("shopping-images", `${fam}/a.webp`);
    const refs = answerOf(["recipe-images/x/y"]);
    expect(await sweepStoredFiles({ root, fetchReferences: refs, now: LATER })).toMatchObject({ removed: 0, waiting: 1 });
    expect(state().candidates).toEqual({ [`shopping-images/${fam}/a.webp`]: new Date(LATER).toISOString() });
    // Not yet: the next run came too soon.
    expect(await sweepStoredFiles({ root, fetchReferences: refs, now: LATER + CANDIDATE_WAIT_MS - 1 })).toMatchObject({ removed: 0, waiting: 1 });
    expect(await sweepStoredFiles({ root, fetchReferences: refs, now: LATER + CANDIDATE_WAIT_MS })).toMatchObject({ removed: 1 });
    expect(existsSync(file)).toBe(false);
    expect(state().candidates).toEqual({});
    // Twice is once.
    expect(await sweepStoredFiles({ root, fetchReferences: refs, now: LATER + 2 * CANDIDATE_WAIT_MS })).toMatchObject({ removed: 0, waiting: 0 });
  });

  test("a candidate a row names again leaves the list, and starts over when let go", async () => {
    recordedLongAgo();
    const fam = randomUUID();
    const name = `recipe-images/${fam}/a.webp`;
    const file = put("recipe-images", `${fam}/a.webp`);
    await sweepStoredFiles({ root, fetchReferences: answerOf(["recipe-images/x/y"]), now: LATER });
    await sweepStoredFiles({ root, fetchReferences: answerOf([name]), now: LATER + CANDIDATE_WAIT_MS });
    expect(state().candidates).toEqual({});
    expect(await sweepStoredFiles({ root, fetchReferences: answerOf(["recipe-images/x/y"]), now: LATER + 2 * CANDIDATE_WAIT_MS })).toMatchObject({ removed: 0, waiting: 1 });
    expect(existsSync(file)).toBe(true);
  });

  test("a due file touched within the grace period waits", async () => {
    const fam = randomUUID();
    const now = Date.now();
    recordedLongAgo({ [`recipe-images/${fam}/new.webp`]: now - CANDIDATE_WAIT_MS - HOUR });
    const file = put("recipe-images", `${fam}/new.webp`);
    expect(await sweepStoredFiles({ root, fetchReferences: answerOf(["recipe-images/x/y"]), now })).toMatchObject({ removed: 0, recent: 1 });
    expect(existsSync(file)).toBe(true);
  });

  test("deleting the state makes the next run only record", async () => {
    recordedLongAgo();
    const fam = randomUUID();
    const file = put("recipe-images", `${fam}/a.webp`);
    await sweepStoredFiles({ root, fetchReferences: answerOf(["recipe-images/x/y"]), now: LATER });
    rmSync(path.join(root, STATE_FILE));
    expect(await sweepStoredFiles({ root, fetchReferences: answerOf(["recipe-images/x/y"]), now: LATER + CANDIDATE_WAIT_MS })).toMatchObject({ recording: true, removed: 0 });
    expect(await twoNights(answerOf(["recipe-images/x/y"]), LATER + 2 * CANDIDATE_WAIT_MS)).toMatchObject({ removed: 0, fromBefore: 1 });
    expect(existsSync(file)).toBe(true);
  });

  test("refuses when the database holds no family, or names no file while files exist", async () => {
    recordedLongAgo();
    const fam = randomUUID();
    const file = put("recipe-images", `${fam}/a.webp`);
    for (const refs of [answerOf(["recipe-images/x/y"], 0), answerOf([])]) {
      const r = await twoNights(refs);
      expect(r.refused).toBeTruthy();
      expect(r.wouldRemove).toEqual([`recipe-images/${fam}/a.webp`]);
    }
    expect(existsSync(file)).toBe(true);
    expect(state().candidates, "a refused run writes nothing down").toEqual({});
  });

  test("refuses to remove more than a run may, and says what", async () => {
    recordedLongAgo();
    const fam = randomUUID();
    const keep = Array.from({ length: 10 }, (_, i) => put("recipe-images", `${fam}/live-${i}.webp`));
    const orphans = Array.from({ length: 30 }, (_, i) => put("recipe-images", `${fam}/orphan-${i}.webp`));
    const refs = answerOf(keep.map((_, i) => `recipe-images/${fam}/live-${i}.webp`));
    const r = await twoNights(refs);
    expect(removalLimit(40)).toBe(20);
    expect(r.removed).toBe(0);
    expect(r.refused).toMatch(/30 files are due/);
    expect(r.wouldRemove.length).toBe(20);
    expect(orphans.every((f) => existsSync(f))).toBe(true);
    // An operator who read the list lets one run through.
    const through = await sweepStoredFiles({ root, fetchReferences: refs, now: LATER + 2 * CANDIDATE_WAIT_MS, maxRemovals: 30 });
    expect(through).toMatchObject({ removed: 30, refused: null });
    expect(keep.every((f) => existsSync(f))).toBe(true);
  });

  test("the limit: at most 200, at least 20, a quarter of the files between", () => {
    expect(removalLimit(0)).toBe(20);
    expect(removalLimit(100)).toBe(25);
    expect(removalLimit(10_000)).toBe(200);
    expect(removalLimit(10_000, 5000)).toBe(5000);
  });

  test("removes nothing when the database gives no usable answer, or the state cannot be read", async () => {
    recordedLongAgo();
    const fam = randomUUID();
    const file = put("recipe-images", `${fam}/a.webp`);
    await expect(sweepStoredFiles({ root, fetchReferences: async () => null, now: LATER })).rejects.toThrow(/nothing removed/);
    await expect(sweepStoredFiles({ root, fetchReferences: async () => ["recipe-images/x/y"], now: LATER })).rejects.toThrow(/nothing removed/);
    await expect(sweepStoredFiles({ root, fetchReferences: async () => { throw new Error("db down"); }, now: LATER })).rejects.toThrow(/db down/);
    writeFileSync(path.join(root, STATE_FILE), "{ not json");
    await expect(twoNights(answerOf(["recipe-images/x/y"]))).rejects.toThrow();
    expect(existsSync(file)).toBe(true);
  });
});

test.describe("a deleted family's files", () => {
  test("go, except what another row still names; another family's are untouched", async () => {
    const gone = randomUUID();
    const other = randomUUID();
    const mine = put("recipe-images", `${gone}/a.webp`);
    const photo = put("family-photos", `${gone}/p.jpg`);
    const restored = put("goal-images", `${gone}/shown-by-other.webp`);
    const othersOrphan = put("recipe-images", `${other}/orphan.webp`);
    const othersLive = put("recipe-images", `${other}/live.webp`);

    const result = await removeFamilyFiles({
      root,
      familyId: gone,
      fetchReferences: answerOf([`goal-images/${gone}/shown-by-other.webp`, `recipe-images/${other}/live.webp`]),
    });
    expect(result).toEqual({ removed: 2, referenced: 1 });
    expect([mine, photo, restored, othersOrphan, othersLive].map((f) => existsSync(f))).toEqual([false, false, true, true, true]);
    // Its emptied folders go too; the one still holding a file stays.
    expect(existsSync(path.join(root, "recipe-images", gone))).toBe(false);
    expect(existsSync(path.join(root, "family-photos", gone))).toBe(false);
    expect(existsSync(path.join(root, "goal-images", gone))).toBe(true);
    expect(existsSync(path.join(root, "recipe-images", other))).toBe(true);

    // Twice is the same as once.
    expect(await removeFamilyFiles({ root, familyId: gone, fetchReferences: answerOf([`goal-images/${gone}/shown-by-other.webp`]) })).toEqual({ removed: 0, referenced: 1 });
  });

  test("no refusal for an empty database, but none without an answer either", async () => {
    // The last family on the server was deleted: no family, no reference.
    const gone = randomUUID();
    const file = put("family-photos", `${gone}/p.jpg`);
    await expect(removeFamilyFiles({ root, familyId: gone, fetchReferences: async () => null })).rejects.toThrow(/nothing removed/);
    expect(existsSync(file)).toBe(true);
    expect(await removeFamilyFiles({ root, familyId: gone, fetchReferences: answerOf([], 0) })).toEqual({ removed: 1, referenced: 0 });
  });
});
