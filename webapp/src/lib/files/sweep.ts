import { type Stats } from "node:fs";
import { lstat, readdir, readFile, rename, rmdir, unlink, utimes, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { PRIVATE_BUCKETS, PUBLIC_BUCKETS, objectFile, type Bucket } from "@/lib/files/store";
import { isUuid } from "@/lib/uuid";
import { isReferenced, referenceAnswer, type ReferenceAnswer } from "@/lib/files/references";

/**
 * Removing stored files that no row names any more (#705).
 *
 * A picture kept from the web, an uploaded one and a photo of the library are
 * files under FILES_DIR; rows hold their URL or key. When a row went, or was
 * pointed at another picture, its file stayed on disk for good.
 *
 * One rule decides: a file goes only when no row of any family names it,
 * binned rows included (migrations/122_stored_file_references.sql,
 * lib/files/references.ts). That is reference counting without a counter to
 * keep in step: two rows sharing one kept copy keep it until both are gone,
 * a row in the recycle bin keeps its picture until it is purged, and a
 * family restored from a JSON backup, whose rows still name the old
 * family's files, keeps them.
 *
 * When, in two phases. A file found unreferenced is first only written down
 * (STATE_FILE, with the time it was first seen). A later run removes it if
 * it is still unreferenced at least CANDIDATE_WAIT_MS after that, and its
 * inode has not changed for SWEEP_GRACE_MS; one that a row names again in
 * between leaves the list. Besides the nightly run, a frequent pass that
 * removes nothing (`remove: false`, every quarter of an hour with the task
 * days) checks the list, so a row that names a file again for a while --
 * an undo, an offline replay -- restarts that file's wait even when it lets
 * go again before night. Only a reference that comes and goes between two
 * such passes is not seen. So a picture is never removed the night its last
 * row let go: an edit dialog still open on another screen, the shopping
 * list's offline queue replaying a create, or an undo writing the old URL
 * back all have a day.
 *
 * Which files are never removed by the sweep:
 *  - any file in the folder of a family the database does not hold (by the
 *    folder's name, migrations/123_stored_file_family_ids.sql): files
 *    copied in for another server's family, a deleted family's leftovers,
 *    the old family id a JSON restore's rows still point at. A file in an
 *    existing family's folder is the sweep's whatever its age, so pictures
 *    left over from before the sweep go too, by the same two runs;
 *  - anything outside `<FILES_DIR>/<bucket>/<family id>/…` of the app's own
 *    buckets (a bucket's top level, the restore's staging folder);
 *  - a symbolic link (never followed either), and any name that does not
 *    come back unchanged from objectFile, which refuses `..` and the rest;
 *  - a file whose inode changed in the last SWEEP_GRACE_MS: an upload is
 *    stored before its row is written, a restore links a file in (which
 *    moves ctime, not mtime) before it inserts the rows, a files folder
 *    copied in gets new ctimes, and keep-image claims a cached copy
 *    (claimStoredFile) before it points a row at it. The claim and the
 *    sweep's last check-then-unlink take the same lock.
 * The first run, and any run that finds no state file, only records; a run
 * that finds no files at all records nothing.
 *
 * Refusals: the run removes nothing, and says what it would have removed,
 * when the database holds no family; when no row names any file while files
 * exist (an empty or wrong database, or one mid-restore); when the clock
 * reads earlier than the last run, a first-seen time or the newest file
 * (clockRefusal); when more files are due than a run may remove
 * (removalLimit); and when more than half of all files are due, which is
 * what a database restored from an older dump looks like on a small
 * install. Up to TINY_INSTALL files in all, that last rule lets one file go
 * a run instead, so a household with two or three pictures is still tidied.
 * FILES_SWEEP_MAX_REMOVALS lets one named night past the last two
 * (removalOverride). Files are listed first and the references read after,
 * so a row written meanwhile is in the answer. Each removal stands on its
 * own, and the state file is replaced atomically, so a run that stops
 * halfway is finished by the next one, and a second run finds nothing more
 * to do.
 *
 * A family's deletion removes its files at once, by the same reference rule
 * but without the wait (removeFamilyFiles).
 */

/** How long a file's inode must have been left alone before the sweep may remove it. */
export const SWEEP_GRACE_MS = 24 * 60 * 60_000;

/**
 * How long a file must have been unreferenced, from the run that first saw
 * it so, before a later run may remove it. 20 h rather than 24 h so that the
 * next nightly run qualifies whatever its jitter; the inode check above still
 * holds a recently touched file a full day.
 */
export const CANDIDATE_WAIT_MS = 20 * 60 * 60_000;

/** In FILES_DIR itself, beside the buckets: never a bucket name, never a key. */
export const STATE_FILE = ".file-sweep-state.json";

/** At most this many files in one run, unless more than a quarter of all files... see removalLimit. */
export const MAX_REMOVALS = 200;
/** ...and up to this many whatever the share. */
export const SMALL_REMOVALS = 20;
/**
 * At most this many files in all: a run removes one at a time, however
 * large a share that is, instead of refusing. More files than this and a
 * run where more than half of them are due removes nothing.
 */
export const TINY_INSTALL = 3;
/** How far the clock may read behind a recorded time before a run refuses. */
export const CLOCK_SLACK_MS = 5 * 60_000;

/**
 * How many files one run may remove: never more than MAX_REMOVALS, and more
 * than SMALL_REMOVALS only while it is at most a quarter of the files. A
 * database that answers short (a wrong volume, a half-finished restore) makes
 * most files look unreferenced at once; a household tidying up removes a few
 * pictures at a time. `override` (FILES_SWEEP_MAX_REMOVALS, removalOverride)
 * replaces both for an operator who has checked the refusal's list.
 */
export function removalLimit(files: number, override?: number): number {
  if (override !== undefined && Number.isInteger(override) && override >= 0) return override;
  return Math.min(MAX_REMOVALS, Math.max(SMALL_REMOVALS, Math.floor(files / 4)));
}

const BUCKETS: readonly Bucket[] = [...PUBLIC_BUCKETS, ...PRIVATE_BUCKETS];
/** Keys are `<family>/<name>`; the photo library and restores nest a little. */
const MAX_DEPTH = 6;

export interface StoredFile {
  bucket: Bucket;
  key: string;
  file: string;
}

const nameOf = (f: { bucket: string; key: string }) => `${f.bucket}/${f.key}`;

// ---------------------------------------------------------------------------
// One lock per file, for this process: claimStoredFile and the sweep's last
// check before unlinking never interleave. On globalThis, so every route's
// copy of this module shares it.
const LOCKS_KEY = Symbol.for("tiedenwerk.files.sweep.locks");
type Locks = Map<string, Promise<unknown>>;
const locks: Locks = ((globalThis as Record<symbol, unknown>)[LOCKS_KEY] as Locks | undefined) ??
  ((globalThis as Record<symbol, unknown>)[LOCKS_KEY] = new Map() as Locks) as Locks;

export async function withFileLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  const before = locks.get(file) ?? Promise.resolve();
  const run = before.catch(() => {}).then(work);
  const tail = run.catch(() => {});
  locks.set(file, tail);
  try {
    return await run;
  } finally {
    if (locks.get(file) === tail) locks.delete(file);
  }
}

// ---------------------------------------------------------------------------

async function isRealDirectory(dir: string): Promise<boolean> {
  try {
    return (await lstat(dir)).isDirectory();
  } catch {
    return false;
  }
}

async function walk(bucket: Bucket, root: string, dir: string, segments: string[], out: StoredFile[]): Promise<void> {
  if (segments.length > MAX_DEPTH) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const next = [...segments, entry.name];
    const full = path.join(dir, entry.name);
    // Dirent types come from lstat: a symbolic link is neither of these.
    if (entry.isDirectory()) {
      await walk(bucket, root, full, next, out);
    } else if (entry.isFile()) {
      const key = next.join("/");
      if (objectFile(bucket, key, root) === full) out.push({ bucket, key, file: full });
    }
  }
}

/**
 * Every stored file under a family's folder, in every bucket; only that
 * family's when `familyId` is given.
 */
export async function listStoredFiles(root: string, familyId?: string): Promise<StoredFile[]> {
  if (familyId !== undefined && !isUuid(familyId)) throw new Error(`not a family id: ${familyId}`);
  const out: StoredFile[] = [];
  for (const bucket of BUCKETS) {
    const bucketDir = path.join(root, bucket);
    if (!(await isRealDirectory(bucketDir))) continue;
    let families;
    try {
      families = await readdir(bucketDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of families) {
      if (!entry.isDirectory() || !isUuid(entry.name)) continue;
      if (familyId !== undefined && entry.name.toLowerCase() !== familyId.toLowerCase()) continue;
      await walk(bucket, root, path.join(bucketDir, entry.name), [entry.name], out);
    }
  }
  return out;
}

export type Removal = "removed" | "gone" | "recent" | "kept";

/**
 * Remove one listed file, after checking again, under the file's lock, what
 * it is: still the file its bucket and key name, still a plain file (not a
 * link), and, when `unchangedSince` is given, not touched since then.
 */
export async function removeStoredFile(f: StoredFile, root: string, unchangedSince?: number): Promise<Removal> {
  if (objectFile(f.bucket, f.key, root) !== f.file) return "kept";
  return withFileLock(f.file, async () => {
    let stats;
    try {
      stats = await lstat(f.file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return "gone";
      throw err;
    }
    if (!stats.isFile()) return "kept";
    if (unchangedSince !== undefined && Math.max(stats.ctimeMs, stats.mtimeMs) > unchangedSince) return "recent";
    try {
      await unlink(f.file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return "gone";
      throw err;
    }
    return "removed";
  });
}

/**
 * Mark a stored file as just used, so the sweep leaves it alone for the grace
 * period: its ctime moves, its mtime (and so the ETag browsers hold, whole
 * milliseconds) does not. False when there is no such plain file.
 */
export async function claimStoredFile(bucket: Bucket, key: string, root: string): Promise<boolean> {
  const file = objectFile(bucket, key, root);
  if (!file) return false;
  return withFileLock(file, async () => {
    try {
      const stats = await lstat(file);
      if (!stats.isFile()) return false;
      await utimes(file, Date.now() / 1000, stats.mtimeMs / 1000);
      return true;
    } catch {
      return false;
    }
  });
}

// ---------------------------------------------------------------------------

export interface SweepState {
  /** When the sweep first recorded here. */
  recordedAt: number;
  /** When a run last wrote this state: a later run whose clock reads earlier refuses. */
  lastRun: number;
  /** Unreferenced files, and when a run first found them so. */
  candidates: Record<string, number>;
}

/** The state; null when there is none (or it was deleted). Throws on a file it cannot read. */
export async function readState(root: string): Promise<SweepState | null> {
  let text: string;
  try {
    text = await readFile(path.join(root, STATE_FILE), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const parsed = JSON.parse(text) as { recorded_at?: unknown; last_run?: unknown; candidates?: unknown };
  const recordedAt = typeof parsed.recorded_at === "string" ? Date.parse(parsed.recorded_at) : NaN;
  // A state from before last_run was written: its recorded_at stands in.
  const lastRun = parsed.last_run === undefined ? recordedAt
    : typeof parsed.last_run === "string" ? Date.parse(parsed.last_run) : NaN;
  const c = parsed.candidates;
  if (!Number.isFinite(recordedAt) || !Number.isFinite(lastRun) || !c || typeof c !== "object" || Array.isArray(c) ||
      Object.values(c).some((t) => typeof t !== "string" || !Number.isFinite(Date.parse(t)))) {
    throw new Error(`${STATE_FILE} is not a file sweep state`);
  }
  const candidates: Record<string, number> = {};
  for (const [name, t] of Object.entries(c as Record<string, string>)) candidates[name] = Date.parse(t);
  return { recordedAt, lastRun, candidates };
}

async function writeState(root: string, state: SweepState): Promise<void> {
  const target = path.join(root, STATE_FILE);
  const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  const body = {
    note:
      "The file sweep's state. candidates are unreferenced files and when they were first found so; " +
      "last_run is when a run last wrote this. Deleting this file makes the next run only record, " +
      "and restarts every file's wait.",
    recorded_at: new Date(state.recordedAt).toISOString(),
    last_run: new Date(state.lastRun).toISOString(),
    candidates: Object.fromEntries(
      Object.entries(state.candidates).sort(([a], [b]) => a.localeCompare(b)).map(([k, t]) => [k, new Date(t).toISOString()]),
    ),
  };
  await writeFile(tmp, JSON.stringify(body, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  await rename(tmp, target);
}

async function answer(fetchReferences: () => Promise<unknown>): Promise<ReferenceAnswer> {
  const a = referenceAnswer(await fetchReferences());
  if (!a) throw new Error("the database did not say which files are referenced; nothing removed");
  return a;
}

/**
 * Why the clock cannot be trusted this run, or null. Every wait is measured
 * on it: a clock that reads early (no time sync yet after a reboot, a dead
 * RTC) would write first-seen times in the past, and the next correct run
 * would find them a day old at once; one that read late before leaves
 * first-seen times in the future. Each check allows CLOCK_SLACK_MS.
 */
export function clockRefusal(
  now: number,
  state: SweepState | null,
  newest: { name: string; time: number } | null,
): string | null {
  const at = (t: number) => new Date(t).toISOString();
  if (state && now + CLOCK_SLACK_MS < state.lastRun) {
    return `the clock (${at(now)}) is behind the sweep's last run (${at(state.lastRun)})`;
  }
  if (state && now + CLOCK_SLACK_MS < state.recordedAt) {
    return `the clock (${at(now)}) is behind the sweep's first record (${at(state.recordedAt)})`;
  }
  if (state) {
    for (const [name, t] of Object.entries(state.candidates)) {
      if (t > now + CLOCK_SLACK_MS) return `the clock (${at(now)}) is behind the time ${name} was first seen (${at(t)})`;
    }
  }
  if (newest && newest.time > now + CLOCK_SLACK_MS) {
    return `the clock (${at(now)}) is behind the newest file's date (${newest.name}, ${at(newest.time)})`;
  }
  return null;
}

/**
 * FILES_SWEEP_MAX_REMOVALS, which lets one refused night through: it must
 * name the night it is for, as `<count>@<YYYY-MM-DD>` (the server's date of
 * that run), and is ignored on any other date. So a value left behind in a
 * template or an env file cannot switch the limits off for good. `note` is
 * what to log, on every run while the variable is set at all.
 */
export function removalOverride(value: string | undefined, now: number): { maxRemovals?: number; note: string | null } {
  const raw = value?.trim();
  if (!raw) return { note: null };
  const d = new Date(now);
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const m = /^(\d{1,6})@(\d{4}-\d{2}-\d{2})$/.exec(raw);
  if (!m) {
    return { note: `FILES_SWEEP_MAX_REMOVALS="${raw}" is ignored: it must name the night it is for, as <count>@${today}` };
  }
  if (m[2] !== today) {
    return { note: `FILES_SWEEP_MAX_REMOVALS is set for ${m[2]}, not today (${today}): ignored. Remove it.` };
  }
  return {
    maxRemovals: Number(m[1]),
    note: `FILES_SWEEP_MAX_REMOVALS lets up to ${m[1]} file(s) go tonight, past the usual limits. Remove it afterwards.`,
  };
}

export interface SweepResult {
  /** Files under family folders. */
  files: number;
  removed: number;
  /** Written down this run, or still waiting out CANDIDATE_WAIT_MS. */
  waiting: number;
  /** Due, but the inode changed within the grace period. */
  recent: number;
  /** Unreferenced, but in the folder of a family the database does not hold: left alone. */
  noFamily: number;
  /** This run only recorded (no state yet). */
  recording: boolean;
  /** Why this run removed nothing although files were due; null when it did not refuse. */
  refused: string | null;
  /** What a refused run would have removed (or, for an empty answer, what it found), at most 20. */
  wouldRemove: string[];
}

/**
 * One run of the sweep. `remove: false` is the frequent pass: it brings the
 * candidates up to date (a file a row names again leaves the list, a newly
 * unreferenced one is written down) and removes nothing.
 */
export async function sweepStoredFiles(options: {
  root: string;
  fetchReferences: () => Promise<unknown>;
  now?: number;
  maxRemovals?: number;
  remove?: boolean;
}): Promise<SweepResult> {
  // One run at a time per folder, the frequent pass included: two runs
  // writing the state from the same read would undo each other's news.
  return withFileLock(path.join(options.root, STATE_FILE), () => sweepOnce(options));
}

async function sweepOnce(options: {
  root: string;
  fetchReferences: () => Promise<unknown>;
  now?: number;
  maxRemovals?: number;
  remove?: boolean;
}): Promise<SweepResult> {
  const { root, fetchReferences } = options;
  const now = options.now ?? Date.now();
  const remove = options.remove ?? true;

  const files = await listStoredFiles(root);
  const state = await readState(root);
  const { families, familyIds, refs } = await answer(fetchReferences);
  if (!familyIds) throw new Error("the database did not list its families (migration 123); nothing removed");
  const result: SweepResult = {
    files: files.length, removed: 0, waiting: 0, recent: 0, noFamily: 0, recording: false, refused: null, wouldRemove: [],
  };
  const sample = (list: StoredFile[]) => list.slice(0, 20).map(nameOf);

  if (files.length > 0 && families === 0) {
    return { ...result, refused: "the database holds no family", wouldRemove: sample(files) };
  }
  if (files.length > 0 && refs.size === 0) {
    return { ...result, refused: "no row names any stored file", wouldRemove: sample(files) };
  }

  const stats = new Map<StoredFile, Stats>();
  let newest: { name: string; time: number } | null = null;
  for (const f of files) {
    try {
      const s = await lstat(f.file);
      stats.set(f, s);
      const time = Math.max(s.mtimeMs, s.ctimeMs);
      if (!newest || time > newest.time) newest = { name: nameOf(f), time };
    } catch {
      // Gone since the listing.
    }
  }
  const clock = clockRefusal(now, state, newest);
  if (clock) return { ...result, refused: clock };

  if (!state) {
    // Nothing to wait from yet: record nothing, or the record would cover an
    // empty folder and not the files copied in after it.
    if (files.length > 0) await writeState(root, { recordedAt: now, lastRun: now, candidates: {} });
    return { ...result, recording: true };
  }

  const candidates: Record<string, number> = {};
  const due: StoredFile[] = [];
  for (const f of files) {
    if (isReferenced(f.bucket, f.key, refs)) continue;
    if (!stats.has(f)) continue;
    // Only ever a file in the folder of a family this database holds: a
    // folder copied in for another (another server's family, a deleted one,
    // a JSON restore's old id) is never the sweep's.
    if (!familyIds.has(f.key.slice(0, f.key.indexOf("/")).toLowerCase())) {
      result.noFamily++;
      continue;
    }
    const name = nameOf(f);
    const firstSeen = state.candidates[name] ?? now;
    candidates[name] = firstSeen;
    if (remove && now - firstSeen >= CANDIDATE_WAIT_MS) due.push(f);
    else result.waiting++;
  }

  const refuse = async (why: string) => {
    await writeState(root, { recordedAt: state.recordedAt, lastRun: now, candidates });
    return { ...result, waiting: result.waiting + due.length, refused: why, wouldRemove: sample(due) };
  };
  const override = options.maxRemovals;
  const limit = removalLimit(files.length, override);
  if (due.length > limit) {
    return refuse(`${due.length} files are due, more than one run may remove (${limit} of ${files.length})`);
  }
  if (override === undefined && due.length * 2 > files.length) {
    if (files.length > TINY_INSTALL) {
      return refuse(`${due.length} of ${files.length} files are due, more than half of them`);
    }
    // A handful of files: one a run, the longest waiting first, so a
    // household that removes most of its few pictures is still tidied.
    due.sort((a, b) => candidates[nameOf(a)] - candidates[nameOf(b)]);
    result.waiting += due.length - 1;
    due.splice(1);
  }

  for (const f of due) {
    const r = await removeStoredFile(f, root, now - SWEEP_GRACE_MS);
    if (r === "removed" || r === "gone") {
      delete candidates[nameOf(f)];
      if (r === "removed") result.removed++;
    } else if (r === "recent") {
      result.recent++;
    }
  }
  // Candidates a row names again, or that are gone, are not carried over.
  await writeState(root, { recordedAt: state.recordedAt, lastRun: now, candidates });
  return result;
}

/** Remove empty folders under `dir`, deepest first, and `dir` itself if it ends up empty. */
async function removeEmptyDirs(dir: string, depth = 0): Promise<void> {
  if (depth > MAX_DEPTH) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) await removeEmptyDirs(path.join(dir, entry.name), depth + 1);
  }
  await rmdir(dir).catch(() => {});
}

export interface FamilyFilesResult {
  removed: number;
  /** Still named by a row (another family's, restored from a backup of this one). */
  referenced: number;
}

/**
 * After a family is deleted: remove every file under its folders that no row
 * names, at once, then the folders it emptied. Call it only once the
 * family's rows are gone.
 *
 * Unlike the nightly sweep: no day's wait, no cap and no refusal for an
 * empty database. No row of a family that no
 * longer exists can be about to name a file, deleting the family is the
 * household asking for exactly this, and the database that answers is the
 * one that has just deleted the family (it may rightly hold no family any
 * more). What another family's rows still name is kept: a family restored
 * from this one's JSON backup still shows those files.
 *
 * So a deleted family's photo library and pictures are gone from the
 * server. An old JSON backup of it restores without them (it never carried
 * files; the restore found them on this disk); the .zip backup carries its
 * files and restores whole.
 */
export async function removeFamilyFiles(options: {
  root: string;
  familyId: string;
  fetchReferences: () => Promise<unknown>;
}): Promise<FamilyFilesResult> {
  const { root, familyId, fetchReferences } = options;
  const files = await listStoredFiles(root, familyId);
  const { refs } = await answer(fetchReferences);
  const result: FamilyFilesResult = { removed: 0, referenced: 0 };
  for (const f of files) {
    if (isReferenced(f.bucket, f.key, refs)) {
      result.referenced++;
      continue;
    }
    if ((await removeStoredFile(f, root)) === "removed") result.removed++;
  }
  for (const bucket of BUCKETS) {
    const dir = path.join(root, bucket, familyId);
    if (await isRealDirectory(dir)) await removeEmptyDirs(dir);
  }
  return result;
}
