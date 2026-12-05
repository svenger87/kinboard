import { PRIVATE_BUCKETS, isBucket, isPublicBucket, objectFile } from "@/lib/files/store";

/**
 * The backup archive's layout (Download backup, a .zip; lib/backup/zip.ts):
 *
 *   files/<bucket>/<key>     every uploaded file the family's rows refer to:
 *                            the photo library (photos and thumbnails) and
 *                            the pictures of recipes, vehicles, goals, the
 *                            catalogue, birthdays and people
 *   tiedenwerk-backup.json   the same document GET /api/export answers, with
 *                            `storage.files` listing every file above by
 *                            bucket, key, size and SHA-256 — last, because
 *                            the hashes are worked out while the files go out
 *
 * A restore reads it front to back, so it learns what the files should be
 * only at the end: it stages them, then holds each against the list, and
 * restores nothing unless every one matches.
 */

export const DOCUMENT_NAME = "tiedenwerk-backup.json";

/** A backup document is held in memory, as the JSON restore always held it. */
export const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;
/** One uploaded file: a photo is at most 25 MB when uploaded, re-encoded a little either way. */
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_ENTRIES = 200_000;
export const MAX_ARCHIVE_BYTES = 200 * 1024 ** 3;

/**
 * Whether a file a backup refers to is the exporting family's own, and so
 * may go into its backup. Every upload is stored under `<family id>/…`, so
 * the key must be; a public bucket's file is reached through a URL column,
 * which the browser can write, so the URL alone proves nothing. A private
 * bucket's file (the photo library) only through the family's own
 * family_photos rows, never through a URL.
 */
export function ownStorageObject(familyId: string, object: { table?: unknown; bucket?: unknown; path?: unknown }): boolean {
  const { table, bucket, path } = object;
  if (typeof bucket !== "string" || typeof path !== "string" || !familyId) return false;
  if (!path.startsWith(`${familyId}/`) || !objectFile(bucket, path, "/backup-check")) return false;
  if ((PRIVATE_BUCKETS as readonly string[]).includes(bucket)) return table === "family_photos";
  return isPublicBucket(bucket) && table !== "family_photos";
}

export function fileEntryName(bucket: string, key: string): string {
  return `files/${bucket}/${key}`;
}

export type EntryName = { kind: "document" } | { kind: "file"; bucket: string; key: string };

/**
 * What an entry's name means, or null for one no backup has: an absolute
 * path, `..`, a backslash, a folder, a bucket this server doesn't have.
 * objectFile does the key checks the storage layer does for every key.
 */
export function parseEntryName(name: string): EntryName | null {
  if (name === DOCUMENT_NAME) return { kind: "document" };
  const m = name.match(/^files\/([^/]+)\/(.+)$/);
  if (!m || !isBucket(m[1])) return null;
  if (!objectFile(m[1], m[2], "/backup-check")) return null;
  return { kind: "file", bucket: m[1], key: m[2] };
}

export interface ManifestFile {
  bucket: string;
  path: string;
  size: number;
  sha256: string;
}

/** The archive's file list from its document, keyed `<bucket>/<key>`; null when there is none. */
export function manifestFiles(doc: unknown): Map<string, ManifestFile> | null {
  const storage = doc && typeof doc === "object" ? (doc as Record<string, unknown>).storage : undefined;
  const files = storage && typeof storage === "object" ? (storage as Record<string, unknown>).files : undefined;
  if (!Array.isArray(files)) return null;
  const out = new Map<string, ManifestFile>();
  for (const f of files) {
    if (!f || typeof f !== "object") return null;
    const { bucket, path, size, sha256 } = f as Record<string, unknown>;
    if (typeof bucket !== "string" || typeof path !== "string" || typeof size !== "number" || typeof sha256 !== "string") return null;
    out.set(`${bucket}/${path}`, { bucket, path, size, sha256 });
  }
  return out;
}

export interface StagedFile {
  bucket: string;
  key: string;
  file: string;
  size: number;
  sha256: string;
}

/**
 * Why the staged files don't match the document, or null when every one is
 * listed with its size and hash. A listed file the archive lacks is not an
 * error: the restore falls back to this server's disk for it, as for a JSON
 * backup.
 */
export function manifestMismatch(staged: Iterable<StagedFile>, manifest: Map<string, ManifestFile>): string | null {
  for (const s of staged) {
    const listed = manifest.get(`${s.bucket}/${s.key}`);
    if (!listed) return `${fileEntryName(s.bucket, s.key)} is not listed in the backup`;
    if (listed.size !== s.size || listed.sha256 !== s.sha256) return `${fileEntryName(s.bucket, s.key)} does not match the backup's checksum`;
  }
  return null;
}
