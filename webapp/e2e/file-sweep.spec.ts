import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { isReferenced, referenceAnswer, referenceSet } from "../src/lib/files/references";
import {
  CANDIDATE_WAIT_MS,
  CLOCK_SLACK_MS,
  STATE_FILE,
  SWEEP_GRACE_MS,
  BACKLOG_BATCH,
  NIGHTLY_RUN,
  claimStoredFile,
  clockRefusal,
  nextRunDate,
  noteDeletedFamily,
  listStoredFiles,
  removalLimit,
  removalOverride,
  removeFamilyFiles,
  removeStoredFile,
  sweepReport,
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
/** The families whose folders put() made: the database "holds" them unless a test says otherwise. */
let known: Set<string>;
test.beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "file-sweep-"));
  known = new Set();
});
test.afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(bucket: string, key: string): string {
  const file = path.join(root, bucket, ...key.split("/"));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "x");
  known.add(key.split("/")[0]);
  return file;
}

/** A state recorded long ago, so files made here count as made since. */
function recordedLongAgo(candidates: Record<string, number> = {}): void {
  writeFileSync(path.join(root, STATE_FILE), JSON.stringify({
    recorded_at: new Date(LONG_AGO).toISOString(),
    candidates: Object.fromEntries(Object.entries(candidates).map(([k, t]) => [k, new Date(t).toISOString()])),
  }));
}

const SOME_FAMILY = randomUUID();
/** The database's answer: `references`, and the families put() made (or none, or all but `absent`). */
const answerOf = (references: string[], families?: 0 | { absent: string[] }) => async () => {
  const ids = families === 0 ? []
    : [...known].filter((id) => !(families && families.absent.includes(id)));
  if (families !== 0 && ids.length === 0) ids.push(SOME_FAMILY);
  return { families: ids.length, family_ids: ids, references };
};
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

    const fam = randomUUID();
    const file = put("family-photos", `${fam}/p.jpg`);
    expect(await sweepStoredFiles({ root, fetchReferences: answerOf(["recipe-images/x/y"]), now: LATER })).toMatchObject({ recording: true, removed: 0, waiting: 0 });
    expect(state().candidates, "the recording run writes no file down").toEqual({});
    expect(existsSync(file)).toBe(true);
  });

  test("an old file in an existing family's folder goes like any other; a folder of no family here is never touched", async () => {
    recordedLongAgo();
    const fam = randomUUID();
    const stranger = randomUUID();
    // A picture from long before the sweep's first run (cp -a, rsync -a, tar keep dates).
    const old = put("recipe-images", `${fam}/left-over.webp`);
    const long = new Date(LONG_AGO - 24 * HOUR);
    utimesSync(old, long, long);
    put("recipe-images", `${fam}/live.webp`);
    put("recipe-images", `${fam}/live-2.webp`);
    // Another server's family copied in, old dates and new: not this database's.
    const theirsOld = put("family-photos", `${stranger}/old.jpg`);
    utimesSync(theirsOld, long, long);
    const theirsNew = put("recipe-images", `${stranger}/new.webp`);
    const refs = answerOf([`recipe-images/${fam}/live.webp`, `recipe-images/${fam}/live-2.webp`], { absent: [stranger] });
    const r = await twoNights(refs);
    expect(r).toMatchObject({ removed: 1, noFamily: 2, refused: null });
    expect([existsSync(old), existsSync(theirsOld), existsSync(theirsNew)]).toEqual([false, true, true]);
    expect(Object.keys(state().candidates), "never even written down").toEqual([]);
  });

  test("without the database's list of families, nothing is removed", async () => {
    recordedLongAgo();
    const file = put("recipe-images", `${randomUUID()}/a.webp`);
    // A database with 122 but not 123.
    const old = async () => ({ families: 1, references: ["recipe-images/x/y"] });
    await expect(twoNights(old)).rejects.toThrow(/did not list its families/);
    // A list that does not match the count is no answer.
    await expect(twoNights(async () => ({ families: 2, family_ids: [SOME_FAMILY], references: ["recipe-images/x/y"] }))).rejects.toThrow(/nothing removed/);
    expect(existsSync(file)).toBe(true);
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
    // The wait starts over: written down again, not removed on first sight.
    expect(await sweepStoredFiles({ root, fetchReferences: answerOf(["recipe-images/x/y"]), now: LATER + 2 * CANDIDATE_WAIT_MS })).toMatchObject({ removed: 0, waiting: 1 });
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

test.describe("the frequent pass", () => {
  test("removes nothing, writes new candidates down and drops one a row names again", async () => {
    recordedLongAgo();
    const fam = randomUUID();
    const name = `recipe-images/${fam}/a.webp`;
    const file = put("recipe-images", `${fam}/a.webp`);
    put("recipe-images", `${fam}/live.webp`);
    put("recipe-images", `${fam}/live-2.webp`);
    const live = [`recipe-images/${fam}/live.webp`, `recipe-images/${fam}/live-2.webp`];
    const released = answerOf(live);
    // Long overdue, but this pass never removes.
    recordedLongAgo({ [name]: LATER - 10 * CANDIDATE_WAIT_MS });
    expect(await sweepStoredFiles({ root, fetchReferences: released, now: LATER, remove: false })).toMatchObject({ removed: 0, waiting: 1 });
    expect(existsSync(file)).toBe(true);
    // Released, named again for an hour in the afternoon, released again before night.
    await sweepStoredFiles({ root, fetchReferences: answerOf([...live, name]), now: LATER + HOUR, remove: false });
    expect(state().candidates).toEqual({});
    await sweepStoredFiles({ root, fetchReferences: released, now: LATER + 2 * HOUR, remove: false });
    // The night: the file's day starts at the pass that saw it released again.
    expect(await sweepStoredFiles({ root, fetchReferences: released, now: LATER + 3 * HOUR })).toMatchObject({ removed: 0, waiting: 1 });
    expect(existsSync(file)).toBe(true);
    expect(await sweepStoredFiles({ root, fetchReferences: released, now: LATER + 2 * HOUR + CANDIDATE_WAIT_MS })).toMatchObject({ removed: 1 });
  });

  test("runs one at a time with the nightly run", async () => {
    recordedLongAgo();
    const fam = randomUUID();
    put("recipe-images", `${fam}/a.webp`);
    let release!: () => void;
    let asked = 0;
    const slow = async () => {
      asked++;
      await new Promise<void>((r) => (release = r));
      return { families: 1, family_ids: [fam], references: ["recipe-images/x/y"] };
    };
    const first = sweepStoredFiles({ root, fetchReferences: slow, now: LATER, remove: false });
    const second = sweepStoredFiles({ root, fetchReferences: answerOf(["recipe-images/x/y"]), now: LATER + HOUR });
    await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(path.join(root, STATE_FILE)) && Object.keys(state().candidates).length, "the second waits for the first").toBe(0);
    expect(asked).toBe(1);
    release();
    await Promise.all([first, second]);
    // The first wrote the file down at LATER; the second carried that over.
    expect(Object.values(state().candidates)).toEqual([new Date(LATER).toISOString()]);
  });

  test("the task-days job runs it", () => {
    const route = readFileSync(path.join(__dirname, "../src/app/api/cron/close-task-days/route.ts"), "utf8");
    expect(route).toMatch(/await recordFileCandidates\(\)/);
  });
});

test.describe("the clock", () => {
  /** A real file is dated by the real clock: a run that thinks it is earlier must not trust itself. */
  const NOW = Date.now();
  const DAY = 24 * HOUR;

  test("refuses when it reads earlier than the last run, a first-seen time or the newest file", () => {
    const st = { recordedAt: NOW - 10 * DAY, lastRun: NOW - DAY, candidates: {}, firstListedAt: null, backlogNoted: false, backlogConfirmed: false, deletedFamilies: [] };
    expect(clockRefusal(NOW, st, null)).toBeNull();
    expect(clockRefusal(NOW - DAY - CLOCK_SLACK_MS - 1, st, null)).toMatch(/behind the sweep's last run/);
    expect(clockRefusal(NOW - DAY - CLOCK_SLACK_MS, st, null)).toBeNull();
    expect(clockRefusal(NOW, { ...st, recordedAt: NOW + DAY }, null)).toMatch(/behind the sweep's first record/);
    expect(clockRefusal(NOW, { ...st, candidates: { "recipe-images/f/a": NOW + DAY } }, null)).toMatch(/recipe-images\/f\/a was first seen/);
    expect(clockRefusal(NOW, null, { name: "recipe-images/f/b", time: NOW + DAY })).toMatch(/newest file's date \(recipe-images\/f\/b/);
    expect(clockRefusal(NOW, null, { name: "recipe-images/f/b", time: NOW + CLOCK_SLACK_MS })).toBeNull();
  });

  test("a recording run with the clock days behind records nothing", async () => {
    const fam = randomUUID();
    put("recipe-images", `${fam}/keep.webp`);
    const pre = put("recipe-images", `${fam}/pre-existing.webp`);
    const refs = answerOf([`recipe-images/${fam}/keep.webp`]);
    const r = await sweepStoredFiles({ root, fetchReferences: refs, now: NOW - 5 * DAY });
    expect(r).toMatchObject({ recording: false, refused: expect.stringMatching(/newest file's date/) });
    expect(existsSync(path.join(root, STATE_FILE))).toBe(false);
    // With the clock right again: record, write down, and only then remove.
    expect(await sweepStoredFiles({ root, fetchReferences: refs, now: NOW + 2 * DAY })).toMatchObject({ recording: true });
    expect(await sweepStoredFiles({ root, fetchReferences: refs, now: NOW + 2 * DAY + HOUR })).toMatchObject({ removed: 0, waiting: 1 });
    expect(existsSync(pre)).toBe(true);
  });

  test("one run with the clock behind cannot shorten a file's wait", async () => {
    const fam = randomUUID();
    put("recipe-images", `${fam}/keep.webp`);
    put("recipe-images", `${fam}/keep-2.webp`);
    const refs = answerOf([`recipe-images/${fam}/keep.webp`, `recipe-images/${fam}/keep-2.webp`]);
    // An honest record, then nights at the right time, the last one just now.
    recordedLongAgo();
    await sweepStoredFiles({ root, fetchReferences: refs, now: NOW + 2 * DAY });
    const f = put("recipe-images", `${fam}/released-minutes-ago.webp`);
    // The clock reads two days early (no time sync yet after a reboot).
    const wrong = await sweepStoredFiles({ root, fetchReferences: refs, now: NOW });
    expect(wrong.refused).toMatch(/behind the sweep's last run/);
    expect(state().candidates, "nothing written with the wrong time").toEqual({});
    // Fixed, the same night: the file is first seen now, not two days ago.
    expect(await sweepStoredFiles({ root, fetchReferences: refs, now: NOW + 2 * DAY + HOUR })).toMatchObject({ removed: 0, waiting: 1 });
    expect(existsSync(f)).toBe(true);
  });

  test("a clock that read late before refuses until it has caught up", async () => {
    const fam = randomUUID();
    put("recipe-images", `${fam}/keep.webp`);
    put("recipe-images", `${fam}/keep-2.webp`);
    const f = put("recipe-images", `${fam}/a.webp`);
    const refs = answerOf([`recipe-images/${fam}/keep.webp`, `recipe-images/${fam}/keep-2.webp`]);
    recordedLongAgo({ [`recipe-images/${fam}/a.webp`]: LATER + 5 * DAY });
    expect((await twoNights(refs)).refused).toMatch(/a\.webp was first seen/);
    expect(existsSync(f)).toBe(true);
  });
});

test.describe("more than half of all files", () => {
  test("a populated but wrong database on a small install removes nothing", async () => {
    recordedLongAgo();
    const fam = randomUUID();
    const files = Array.from({ length: 10 }, (_, i) => put("recipe-images", `${fam}/f${i}.webp`));
    put("recipe-images", `${fam}/keep.webp`);
    const r = await twoNights(answerOf([`recipe-images/${fam}/keep.webp`]));
    expect(r).toMatchObject({ removed: 0, refused: expect.stringMatching(/10 of 11 files are due, more than half/) });
    expect(files.every((f) => existsSync(f))).toBe(true);
  });

  test("half is allowed; four files with three due are refused", async () => {
    recordedLongAgo();
    const fam = randomUUID();
    const live = [0, 1].map((i) => put("recipe-images", `${fam}/live${i}.webp`));
    const gone = [0, 1].map((i) => put("recipe-images", `${fam}/gone${i}.webp`));
    const refs = answerOf(live.map((_, i) => `recipe-images/${fam}/live${i}.webp`));
    expect(await twoNights(refs)).toMatchObject({ removed: 2, refused: null });
    expect(gone.some((f) => existsSync(f))).toBe(false);

    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    recordedLongAgo();
    put("recipe-images", `${fam}/live0.webp`);
    const three = [0, 1, 2].map((i) => put("recipe-images", `${fam}/gone${i}.webp`));
    const r = await twoNights(answerOf([`recipe-images/${fam}/live0.webp`]));
    expect(r).toMatchObject({ removed: 0, refused: expect.stringMatching(/3 of 4 files are due/) });
    expect(three.every((f) => existsSync(f))).toBe(true);
  });

  test("three files or fewer: one a night, the longest waiting first, until done", async () => {
    recordedLongAgo();
    const fam = randomUUID();
    put("recipe-images", `${fam}/live.webp`);
    const first = put("recipe-images", `${fam}/first.webp`);
    const refs = answerOf([`recipe-images/${fam}/live.webp`]);
    await sweepStoredFiles({ root, fetchReferences: refs, now: LATER });
    const second = put("recipe-images", `${fam}/second.webp`);
    // Night 2: both due by now (the second written down a little later), 2 of 3 files.
    await sweepStoredFiles({ root, fetchReferences: refs, now: LATER + HOUR });
    const n2 = await sweepStoredFiles({ root, fetchReferences: refs, now: LATER + HOUR + CANDIDATE_WAIT_MS });
    expect(n2).toMatchObject({ removed: 1, waiting: 1, refused: null });
    expect([existsSync(first), existsSync(second)]).toEqual([false, true]);
    // Night 3: 1 of 2, half: it goes.
    expect(await sweepStoredFiles({ root, fetchReferences: refs, now: LATER + HOUR + 2 * CANDIDATE_WAIT_MS })).toMatchObject({ removed: 1 });
    expect(existsSync(second)).toBe(false);
  });

  test("two pictures, one deleted: it goes", async () => {
    recordedLongAgo();
    const fam = randomUUID();
    put("family-photos", `${fam}/kept.jpg`);
    const deleted = put("family-photos", `${fam}/deleted.jpg`);
    expect(await twoNights(answerOf([`family-photos/${fam}/kept.jpg`]))).toMatchObject({ removed: 1 });
    expect(existsSync(deleted)).toBe(false);
  });
});

test.describe("the backlog from before the sweep", () => {
  const DAY = 24 * HOUR;
  /** `total` files dated long before the record, the first `orphans` of them named by no row. */
  function install(total: number, orphans: number) {
    const fam = randomUUID();
    const names = Array.from({ length: total }, (_, i) => `recipe-images/${fam}/f${String(i).padStart(3, "0")}.webp`);
    const long = new Date(LONG_AGO - DAY);
    for (const n of names) utimesSync(put("recipe-images", n.slice("recipe-images/".length)), long, long);
    return { fam, names, orphans: names.slice(0, orphans), live: names.slice(orphans) };
  }
  /** Nightly runs from a fresh record; the answer may change per night. */
  async function nights(count: number, refs: (night: number) => string[], override?: (night: number) => number | undefined, from = 0) {
    const out: Array<{ removed: number; refused: string | null; started: { queued: number; nights: number } | null; wouldRemove: string[] }> = [];
    for (let n = 0; n < count; n++) {
      const r = await sweepStoredFiles({ root, fetchReferences: answerOf(refs(n)), now: LATER + (from + n) * DAY, maxRemovals: override?.(n) });
      out.push({ removed: r.removed, refused: r.refused, started: r.backlogStarted, wouldRemove: r.wouldRemove });
    }
    return out;
  }

  test("70 of 100 files unreferenced since before: it waits for the operator, then goes 20 a night and says so once", async () => {
    const { orphans, live } = install(100, 70);
    // More than half of all files: it asks first, every night, and nothing goes.
    const waiting = await nights(4, () => live);
    expect(waiting.map((r) => r.removed)).toEqual([0, 0, 0, 0]);
    expect(waiting.slice(1).every((r) => /70 of 100 files are unreferenced leftovers/.test(r.refused ?? ""))).toBe(true);
    expect(waiting[1].wouldRemove.length).toBe(20);
    // The operator sets FILES_SWEEP_MAX_REMOVALS=70@<that night> once.
    const run = await nights(5, () => live, (n) => (n === 0 ? 70 : undefined), 4);
    expect(run.map((r) => r.removed)).toEqual([20, 20, 20, 10, 0]);
    expect(run.every((r) => r.refused === null)).toBe(true);
    expect(run.filter((r) => r.started).map((r) => r.started)).toEqual([{ queued: 70, nights: 4 }]);
    expect(orphans.filter((n) => existsSync(path.join(root, ...n.split("/"))))).toEqual([]);
    expect(live.every((n) => existsSync(path.join(root, ...n.split("/"))))).toBe(true);
    expect(BACKLOG_BATCH).toBe(20);
  });

  test("a less-than-confirming override is not a confirmation", async () => {
    const { live } = install(100, 70);
    const run = await nights(3, () => live, (n) => (n === 2 ? 69 : undefined));
    expect(run.map((r) => r.removed)).toEqual([0, 0, 0]);
    expect(run[2].refused).toMatch(/leftovers/);
  });

  test("a database already wrong at the first look is held, every night", async () => {
    // An older dump with the same family ids: it names 20 of 300.
    const { names } = install(300, 0);
    const run = await nights(10, () => names.slice(0, 20));
    expect(run.reduce((n, r) => n + r.removed, 0)).toBe(0);
    expect(run.slice(1).every((r) => /280 of 300 files are unreferenced leftovers/.test(r.refused ?? ""))).toBe(true);
  });

  test("a state lost on a night the database answers short goes through the same gate", async () => {
    const { names } = install(300, 50);
    const good = names.slice(50);
    await nights(3, () => good);
    rmSync(path.join(root, STATE_FILE));
    // Rebuilt: everything not named now looks like backlog.
    const run = await nights(5, () => names.slice(270), undefined, 3);
    expect(run.reduce((n, r) => n + r.removed, 0)).toBe(0);
    expect(run.slice(1).every((r) => /of \d+ files are unreferenced leftovers/.test(r.refused ?? ""))).toBe(true);
  });

  test("120 of 300: six nights, and new files let go meanwhile go too", async () => {
    const { fam, live } = install(300, 120);
    // Recorded long ago, so that a file made now counts as made since.
    recordedLongAgo();
    const fresh = put("recipe-images", `${fam}/new.webp`);
    const run = await nights(8, () => live);
    expect(run.map((r) => r.removed)).toEqual([0, 21, 20, 20, 20, 20, 20, 0]);
    expect(existsSync(fresh)).toBe(false);
  });

  test("a database that answers short later is still refused, backlog or not", async () => {
    const { live } = install(300, 120);
    // From the fourth night on it misses 100 rows that named old files.
    const run = await nights(7, (n) => (n >= 3 ? live.slice(100) : live));
    expect(run.map((r) => r.removed)).toEqual([0, 0, 20, 20, 0, 0, 0]);
    expect(run.slice(4).every((r) => /100 files are due, more than one run may remove/.test(r.refused ?? ""))).toBe(true);
  });

  test("an old file that loses its row after the first look is not backlog", async () => {
    const { live } = install(300, 0);
    const run = await nights(6, (n) => (n >= 2 ? live.slice(120) : live));
    expect(run.map((r) => r.removed)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(run.slice(3).every((r) => r.refused !== null)).toBe(true);
  });
});

test.describe("a deleted family's leftovers", () => {
  test("are retried each night until its folders are gone, then forgotten", async () => {
    const gone = randomUUID();
    const other = randomUUID();
    const a = put("recipe-images", `${gone}/a.webp`);
    const photo = put("family-photos", `${gone}/p.jpg`);
    const shown = put("goal-images", `${gone}/shown.webp`);
    put("recipe-images", `${other}/live.webp`);
    known.delete(gone);
    await noteDeletedFamily(root, gone);
    expect(state().deleted_families).toEqual([gone]);
    // The removal at deletion failed; another family still shows one picture.
    const refs = answerOf([`recipe-images/${other}/live.webp`, `goal-images/${gone}/shown.webp`]);
    const night1 = await sweepStoredFiles({ root, fetchReferences: refs, now: LATER });
    expect(night1.deletedFamilyFiles).toBe(2);
    expect([existsSync(a), existsSync(photo), existsSync(shown)]).toEqual([false, false, true]);
    expect(existsSync(path.join(root, "recipe-images", gone))).toBe(false);
    expect(state().deleted_families, "a folder is left: still listed").toEqual([gone]);
    // Once nothing names it any more, it goes, and the family is forgotten.
    await sweepStoredFiles({ root, fetchReferences: answerOf([`recipe-images/${other}/live.webp`]), now: LATER + HOUR });
    expect(existsSync(shown)).toBe(false);
    expect(existsSync(path.join(root, "goal-images", gone))).toBe(false);
    expect(state().deleted_families).toEqual([]);
  });

  test("also after the last family, but never the frequent pass, and never a family that exists", async () => {
    const gone = randomUUID();
    const file = put("family-photos", `${gone}/p.jpg`);
    await noteDeletedFamily(root, gone);
    // The frequent pass leaves it to the night.
    await sweepStoredFiles({ root, fetchReferences: answerOf([], 0), now: LATER, remove: false });
    expect(existsSync(file)).toBe(true);
    // A database holding that very family: not touched (and not forgotten).
    const holds = async () => ({ families: 1, family_ids: [gone], references: ["recipe-images/x/y"] });
    await sweepStoredFiles({ root, fetchReferences: holds, now: LATER + HOUR });
    expect(existsSync(file)).toBe(true);
    // No family left at all (the sweep itself would refuse): the retry still runs.
    const r = await sweepStoredFiles({ root, fetchReferences: answerOf([], 0), now: LATER + 2 * HOUR });
    expect(r.deletedFamilyFiles).toBe(1);
    expect(existsSync(file)).toBe(false);
    expect(state().deleted_families).toEqual([]);
  });

  test("writing one down needs a family id, keeps the state, and twice is once", async () => {
    recordedLongAgo({ "recipe-images/x/y.webp": LATER });
    const id = randomUUID();
    await expect(noteDeletedFamily(root, "../etc")).rejects.toThrow(/not a family id/);
    await noteDeletedFamily(root, id);
    await noteDeletedFamily(root, id.toUpperCase());
    expect(state().deleted_families).toEqual([id]);
    expect(Object.keys(state().candidates)).toEqual(["recipe-images/x/y.webp"]);
    writeFileSync(path.join(root, STATE_FILE), JSON.stringify({ ...state(), deleted_families: ["../x"] }));
    await expect(noteDeletedFamily(root, id)).rejects.toThrow(/not a file sweep state/);
  });
});

test.describe("FILES_SWEEP_MAX_REMOVALS", () => {
  test("the refusal names the value for the next run, in the date the check reads", () => {
    const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi).getTime();
    // The run itself, just after 03:30: the next one is tomorrow's.
    expect(nextRunDate(at(2026, 12, 7, 3, 30) + 5_000)).toBe("2026-12-08");
    // Before 03:30 (a run by hand after midnight): tonight's is today's.
    expect(nextRunDate(at(2026, 12, 8, 0, 10))).toBe("2026-12-08");
    // Late evening: across midnight.
    expect(nextRunDate(at(2026, 12, 7, 23, 50))).toBe("2026-12-08");
    // Month and year boundaries.
    expect(nextRunDate(at(2026, 11, 30, 3, 31))).toBe("2026-12-01");
    expect(nextRunDate(at(2026, 12, 31, 4, 0))).toBe("2027-01-01");
    // What the hint names is what the check accepts on that run, and nothing else.
    const refusedAt = at(2026, 12, 7, 3, 30) + 5_000;
    const swept = {
      files: 300, removed: 0, waiting: 120, recent: 0, noFamily: 0, recording: false, due: 120,
      refused: "120 files are due, more than one run may remove (75 of 300)", wouldRemove: ["recipe-images/f/a.webp"],
      backlogRemoved: 0, backlogStarted: null, deletedFamilyFiles: 0,
    };
    const line = sweepReport(swept, refusedAt).find(([level]) => level === "error")![1];
    const value = /FILES_SWEEP_MAX_REMOVALS=(\S+)/.exec(line)![1];
    expect(value).toBe("120@2026-12-08");
    expect(removalOverride(value, at(2026, 12, 8, 3, 30)).maxRemovals).toBe(120);
    expect(removalOverride(value, refusedAt).maxRemovals).toBeUndefined();
  });

  test("the run time is the one the scheduler uses", () => {
    const jobs = readFileSync(path.join(__dirname, "../src/lib/schedule/jobs.ts"), "utf8");
    const schedule = /job\("purge-recycle-bin", "0 (\d+) (\d+) \* \* \*"\)/.exec(jobs);
    expect(schedule, "purge-recycle-bin's schedule").not.toBeNull();
    expect({ hour: Number(schedule![2]), minute: Number(schedule![1]) }).toEqual(NIGHTLY_RUN);
  });

  const at = new Date(2026, 11, 6, 3, 30).getTime();

  test("applies only on the night it names, and is logged whenever set", () => {
    expect(removalOverride(undefined, at)).toEqual({ note: null });
    expect(removalOverride("  ", at)).toEqual({ note: null });
    expect(removalOverride("300@2026-12-06", at)).toMatchObject({ maxRemovals: 300, note: expect.stringMatching(/up to 300/) });
    expect(removalOverride("300@2026-12-05", at).note).toMatch(/set for 2026-12-05, not today/);
    expect(removalOverride("300@2026-12-05", at).maxRemovals).toBeUndefined();
    expect(removalOverride("300@2026-12-07", at).maxRemovals).toBeUndefined();
    // The old form, a bare number, no longer does anything.
    expect(removalOverride("300", at).note).toMatch(/must name the night/);
    expect(removalOverride("300", at).maxRemovals).toBeUndefined();
    expect(removalOverride("-1@2026-12-06", at).maxRemovals).toBeUndefined();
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
    known.delete(gone);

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
