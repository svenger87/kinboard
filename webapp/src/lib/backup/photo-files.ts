import { constants } from "node:fs";
import { copyFile, link, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { objectFile, removeObjects } from "@/lib/files/store";

/**
 * The files behind the uploaded photo library, for /api/import.
 *
 * A backup is one JSON file and carries the photo rows, not the photos: a
 * library of a few hundred photos of up to 25 MB each does not fit in a JSON
 * download, nor in the 25 MB a restore accepts. The files are on the server's
 * disk (FILES_DIR, `family-photos/<family id>/…`). A restore on the same
 * server, or on one the old server's files folder was copied to, finds them
 * there under the backup's family and links them in under the restored
 * family's own keys; a photo whose file isn't there is left out, and the
 * restore says how many.
 *
 * Linked, not copied, where the disk allows: the same bytes, no second copy
 * of a large library. Each family deletes only its own key, so deleting one
 * of the two leaves the other's photo in place.
 */

export const PHOTO_BUCKET = "family-photos" as const;

export type DiskFileAccess = true | "not_signed_in" | "unknown_family" | "unchecked";

/**
 * Whether a restore may link the backup family's files out of this server's
 * files folder. Fails closed:
 *  - the lookup of the backup's family failed: no;
 *  - that family exists here: only for a caller signed in to it, so nobody
 *    takes another family's photos by naming its id;
 *  - it doesn't exist here: only when the restore is the install's first
 *    family (a move to a new server, whose files folder the operator copied
 *    there). On a server that already has families the folder may hold what
 *    a deleted family left, and a hand-made backup naming that family's id
 *    must not pull it out.
 */
export function diskFileAccess(input: {
  lookupFailed: boolean;
  familyExists: boolean;
  familiesAtStart: number | null;
  sessionFamily: string | null | undefined;
  backupFamily: string;
}): DiskFileAccess {
  if (input.lookupFailed) return "unchecked";
  if (!input.familyExists) return input.familiesAtStart === 0 ? true : "unknown_family";
  return input.sessionFamily === input.backupFamily ? true : "not_signed_in";
}

/**
 * The key a photo of `oldFamily` gets in `newFamily`, or null for a key that
 * is not under the backup's own family (a hand-made file naming another
 * family's photo is never followed).
 */
export function restoredPhotoKey(key: unknown, oldFamily: string, newFamily: string): string | null {
  if (typeof key !== "string" || !key.startsWith(`${oldFamily}/`)) return null;
  const rest = key.slice(oldFamily.length + 1);
  return rest ? `${newFamily}/${rest}` : null;
}

/**
 * Make `toKey` the same file as `fromKey`. False when `fromKey` is not a file
 * here (or either key is not a valid key); never overwrites.
 */
export async function linkPhotoFile(fromKey: string, toKey: string, root: string): Promise<boolean> {
  const from = objectFile(PHOTO_BUCKET, fromKey, root);
  const to = objectFile(PHOTO_BUCKET, toKey, root);
  if (!from || !to) return false;
  try {
    if (!(await stat(from)).isFile()) return false;
  } catch {
    return false;
  }
  await mkdir(path.dirname(to), { recursive: true });
  try {
    await link(from, to);
  } catch (err) {
    // A disk without hard links (or the file on another device): a copy,
    // streamed by the OS, still never over an existing file.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EXDEV" && code !== "EPERM" && code !== "ENOTSUP" && code !== "EMLINK") throw err;
    await copyFile(from, to, constants.COPYFILE_EXCL);
  }
  return true;
}

/** Take the linked files out again, when the restore rolls back. */
export async function removePhotoFiles(keys: string[]): Promise<void> {
  if (keys.length > 0) await removeObjects(PHOTO_BUCKET, keys).catch(() => {});
}
