import { lstat, readdir, readFile, rename, unlink, utimes, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { PRIVATE_BUCKETS, PUBLIC_BUCKETS, objectFile, type Bucket } from "@/lib/files/store";
import { isReferenced, referenceSet, type ReferenceSet } from "@/lib/files/references";

/**
 * Removing stored files that no row names any more (#705).
 *
 * A picture kept from the web, an uploaded one and a photo of the library are
 * files under FILES_DIR; rows hold their URL or key. When a row went, or was
 * pointed at another picture, its file stayed on disk for good, and so did
 * every file of a deleted family.
 *
 * One rule decides: a file goes only when no row of any family names it,
 * binned rows included (migrations/122_stored_file_references.sql,
 * lib/files/references.ts). That is reference counting without a counter
 * to keep in step: two rows sharing
 * one kept copy keep it until both are gone, a row in the recycle bin keeps
 * its picture until it is purged, and a family restored from a JSON backup,
 * whose rows still name the old family's files, keeps them.
 *
 * Where it may look, and what it may touch:
 *  - only `<FILES_DIR>/<bucket>/<family id>/…`, for the app's own buckets;
 *    a file anywhere else (a bucket's top level, a folder that is not a
 *    family id, the restore's staging folder) is never listed;
 *  - directories are entered and files removed only as what they are: a
 *    symbolic link is neither followed nor removed, and every name must
 *    come back unchanged from objectFile, which refuses `..` and the rest;
 *  - the nightly sweep leaves a file whose inode changed in the last
 *    SWEEP_GRACE_MS alone: an upload is stored before its row is written,
 *    and a restore links a file in (which changes the inode's ctime, not its
 *    mtime) before it inserts the rows that name it;
 *  - it lists the files first and asks for the references after, so a row
 *    written meanwhile is in the answer.
 * Each removal stands on its own, so a run that stops halfway leaves files
 * that the next one finds, and a second run finds nothing more to do.
 *
 * What the sweep found unreferenced the first time it ran on an install is
 * recorded (BASELINE_FILE) and left alone: those files were orphaned before
 * there was a rule, possibly by a family that was deleted and whose JSON
 * backup someone means to restore on this server. They are counted in every
 * run's log.
 */

/** How long a file must have been left untouched before the sweep may remove it. */
export const SWEEP_GRACE_MS = 24 * 60 * 60_000;

/** In FILES_DIR itself, beside the buckets: never a bucket name, never a key. */
export const BASELINE_FILE = ".file-sweep-baseline.json";

const BUCKETS: readonly Bucket[] = [...PUBLIC_BUCKETS, ...PRIVATE_BUCKETS];
const FAMILY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Keys are `<family>/<name>`; the photo library and restores nest a little. */
const MAX_DEPTH = 6;

export interface StoredFile {
  bucket: Bucket;
  key: string;
  file: string;
}

const nameOf = (f: { bucket: string; key: string }) => `${f.bucket}/${f.key}`;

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
  if (familyId !== undefined && !FAMILY_ID.test(familyId)) throw new Error(`not a family id: ${familyId}`);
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
      if (!entry.isDirectory() || !FAMILY_ID.test(entry.name)) continue;
      if (familyId !== undefined && entry.name.toLowerCase() !== familyId.toLowerCase()) continue;
      await walk(bucket, root, path.join(bucketDir, entry.name), [entry.name], out);
    }
  }
  return out;
}

export type Removal = "removed" | "gone" | "recent" | "kept";

/**
 * Remove one listed file, after checking again what it is: still the file
 * its bucket and key name, still a plain file (not a link), and, when
 * `unchangedSince` is given, not touched since then.
 */
export async function removeStoredFile(f: StoredFile, root: string, unchangedSince?: number): Promise<Removal> {
  if (objectFile(f.bucket, f.key, root) !== f.file) return "kept";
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
}

/**
 * Mark a stored file as just used, so the sweep leaves it alone for the grace
 * period: its ctime moves, its mtime (and so the ETag browsers hold, whole
 * milliseconds) does not.
 * False when there is no such plain file.
 */
export async function claimStoredFile(bucket: Bucket, key: string, root: string): Promise<boolean> {
  const file = objectFile(bucket, key, root);
  if (!file) return false;
  try {
    const stats = await lstat(file);
    if (!stats.isFile()) return false;
    await utimes(file, Date.now() / 1000, stats.mtimeMs / 1000);
    return true;
  } catch {
    return false;
  }
}

/** The recorded first-run orphans; null when the sweep has not run here yet. Throws on a file it cannot read. */
export async function readBaseline(root: string): Promise<Set<string> | null> {
  let text: string;
  try {
    text = await readFile(path.join(root, BASELINE_FILE), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const parsed = JSON.parse(text) as { files?: unknown };
  if (!Array.isArray(parsed.files) || parsed.files.some((f) => typeof f !== "string")) {
    throw new Error(`${BASELINE_FILE} is not a list of files`);
  }
  return new Set(parsed.files as string[]);
}

async function writeBaseline(root: string, files: Iterable<string>, now: number): Promise<void> {
  const target = path.join(root, BASELINE_FILE);
  const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  const body = {
    note: "Stored files no row referred to when the nightly file sweep first ran here. The sweep leaves these alone.",
    recorded_at: new Date(now).toISOString(),
    files: [...files].sort(),
  };
  await writeFile(tmp, JSON.stringify(body, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  await rename(tmp, target);
}

async function references(fetchReferences: () => Promise<unknown>): Promise<ReferenceSet> {
  const refs = referenceSet(await fetchReferences());
  if (!refs) throw new Error("the database did not say which files are referenced; nothing removed");
  return refs;
}

export interface SweepResult {
  /** Files under family folders. */
  files: number;
  removed: number;
  /** Unreferenced, but changed within the grace period. */
  recent: number;
  /** Unreferenced since before the first sweep (BASELINE_FILE), left alone. */
  fromBefore: number;
  /** This run recorded the baseline and removed nothing. */
  firstRun: boolean;
}

export async function sweepStoredFiles(options: {
  root: string;
  fetchReferences: () => Promise<unknown>;
  now?: number;
  graceMs?: number;
}): Promise<SweepResult> {
  const { root, fetchReferences } = options;
  const now = options.now ?? Date.now();
  const graceMs = options.graceMs ?? SWEEP_GRACE_MS;

  const files = await listStoredFiles(root);
  const baseline = await readBaseline(root);
  const refs = await references(fetchReferences);
  const unreferenced = files.filter((f) => !isReferenced(f.bucket, f.key, refs));

  if (!baseline) {
    await writeBaseline(root, unreferenced.map(nameOf), now);
    return { files: files.length, removed: 0, recent: 0, fromBefore: unreferenced.length, firstRun: true };
  }

  const result: SweepResult = { files: files.length, removed: 0, recent: 0, fromBefore: 0, firstRun: false };
  const stillBefore = new Set<string>();
  for (const f of unreferenced) {
    if (baseline.has(nameOf(f))) {
      stillBefore.add(nameOf(f));
      result.fromBefore++;
      continue;
    }
    const r = await removeStoredFile(f, root, now - graceMs);
    if (r === "removed") result.removed++;
    else if (r === "recent") result.recent++;
  }
  // A recorded file that is gone, or that a row names again, leaves the
  // record: should it be orphaned again later, that is a new orphan.
  if (stillBefore.size !== baseline.size) await writeBaseline(root, stillBefore, now);
  return result;
}
