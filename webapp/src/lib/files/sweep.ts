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
 * between leaves the list. So a picture is never removed the night its last
 * row let go: an edit dialog still open on another screen, the shopping
 * list's offline queue replaying a create, or an undo writing the old URL
 * back all have a day.
 *
 * Which files are never removed by the sweep:
 *  - any file whose mtime is older than the moment the sweep first recorded
 *    its state on this install (`recorded_at`): those predate the rule,
 *    whenever they arrived in the folder -- a files folder copied in after a
 *    server move, or restored from a backup, keeps its dates and is left
 *    alone. The first run, and any run that finds no state file, only
 *    records; a run that finds no files at all records nothing, so an empty
 *    folder cannot be "recorded" before the real one is copied in. Deleting
 *    the state file therefore only makes the sweep more cautious;
 *  - anything outside `<FILES_DIR>/<bucket>/<family id>/…` of the app's own
 *    buckets (a bucket's top level, the restore's staging folder);
 *  - a symbolic link (never followed either), and any name that does not
 *    come back unchanged from objectFile, which refuses `..` and the rest;
 *  - a file whose inode changed in the last SWEEP_GRACE_MS: an upload is
 *    stored before its row is written, a restore links a file in (which
 *    moves ctime, not mtime) before it inserts the rows, and keep-image
 *    claims a cached copy (claimStoredFile) before it points a row at it.
 *    The claim and the sweep's last check-then-unlink take the same lock.
 *
 * Refusals: the run removes nothing, and says what it would have removed,
 * when the database holds no family, when no row names any file while files
 * exist (an empty or wrong database, or one mid-restore), or when more files
 * are due than a run may remove (removalLimit). Files are listed first and
 * the references read after, so a row written meanwhile is in the answer.
 * Each removal stands on its own, and the state file is replaced atomically,
 * so a run that stops halfway is finished by the next one, and a second run
 * finds nothing more to do.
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
 * How many files one run may remove: never more than MAX_REMOVALS, and more
 * than SMALL_REMOVALS only while it is at most a quarter of the files. A
 * database that answers short (a wrong volume, a half-finished restore) makes
 * most files look unreferenced at once; a household tidying up removes a few
 * pictures at a time. `override` (FILES_SWEEP_MAX_REMOVALS) replaces both
 * for an operator who has checked the refusal's list.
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
  /** When the sweep first recorded here; files with an older mtime are never its to remove. */
  recordedAt: number;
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
  const parsed = JSON.parse(text) as { recorded_at?: unknown; candidates?: unknown };
  const recordedAt = typeof parsed.recorded_at === "string" ? Date.parse(parsed.recorded_at) : NaN;
  const c = parsed.candidates;
  if (!Number.isFinite(recordedAt) || !c || typeof c !== "object" || Array.isArray(c) ||
      Object.values(c).some((t) => typeof t !== "string" || !Number.isFinite(Date.parse(t)))) {
    throw new Error(`${STATE_FILE} is not a file sweep state`);
  }
  const candidates: Record<string, number> = {};
  for (const [name, t] of Object.entries(c as Record<string, string>)) candidates[name] = Date.parse(t);
  return { recordedAt, candidates };
}

async function writeState(root: string, state: SweepState): Promise<void> {
  const target = path.join(root, STATE_FILE);
  const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  const body = {
    note:
      "The nightly file sweep's state. Files older than recorded_at are never removed by it; " +
      "candidates are unreferenced files and when they were first found so. Deleting this file " +
      "makes the next run only record, and protects every file there is at that moment.",
    recorded_at: new Date(state.recordedAt).toISOString(),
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

export interface SweepResult {
  /** Files under family folders. */
  files: number;
  removed: number;
  /** Written down this run, or still waiting out CANDIDATE_WAIT_MS. */
  waiting: number;
  /** Due, but the inode changed within the grace period. */
  recent: number;
  /** Unreferenced, but older than the sweep's first record here: left alone. */
  fromBefore: number;
  /** This run only recorded (no state yet). */
  recording: boolean;
  /** Why this run removed nothing although files were due; null when it did not refuse. */
  refused: string | null;
  /** What a refused run would have removed (or, for an empty answer, what it found), at most 20. */
  wouldRemove: string[];
}

export async function sweepStoredFiles(options: {
  root: string;
  fetchReferences: () => Promise<unknown>;
  now?: number;
  maxRemovals?: number;
}): Promise<SweepResult> {
  const { root, fetchReferences } = options;
  const now = options.now ?? Date.now();

  const files = await listStoredFiles(root);
  const state = await readState(root);
  const { families, refs } = await answer(fetchReferences);
  const result: SweepResult = {
    files: files.length, removed: 0, waiting: 0, recent: 0, fromBefore: 0, recording: false, refused: null, wouldRemove: [],
  };
  const sample = (list: StoredFile[]) => list.slice(0, 20).map(nameOf);

  if (files.length > 0 && families === 0) {
    return { ...result, refused: "the database holds no family", wouldRemove: sample(files) };
  }
  if (files.length > 0 && refs.size === 0) {
    return { ...result, refused: "no row names any stored file", wouldRemove: sample(files) };
  }

  if (!state) {
    // Nothing to protect yet: record nothing, or the record would cover an
    // empty folder and not the files copied in after it.
    if (files.length > 0) await writeState(root, { recordedAt: now, candidates: {} });
    return { ...result, recording: true };
  }

  const candidates: Record<string, number> = {};
  const due: StoredFile[] = [];
  for (const f of files) {
    if (isReferenced(f.bucket, f.key, refs)) continue;
    let stats;
    try {
      stats = await lstat(f.file);
    } catch {
      continue;
    }
    if (stats.mtimeMs < state.recordedAt) {
      result.fromBefore++;
      continue;
    }
    const name = nameOf(f);
    const firstSeen = state.candidates[name] ?? now;
    candidates[name] = firstSeen;
    if (now - firstSeen >= CANDIDATE_WAIT_MS) due.push(f);
    else result.waiting++;
  }

  const limit = removalLimit(files.length, options.maxRemovals);
  if (due.length > limit) {
    await writeState(root, { recordedAt: state.recordedAt, candidates });
    return {
      ...result,
      waiting: result.waiting + due.length,
      refused: `${due.length} files are due, more than one run may remove (${limit} of ${files.length})`,
      wouldRemove: sample(due),
    };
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
  await writeState(root, { recordedAt: state.recordedAt, candidates });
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
 * Unlike the nightly sweep: no day's wait, no record of files from before,
 * no cap and no refusal for an empty database. No row of a family that no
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
