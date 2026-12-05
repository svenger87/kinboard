import { stat } from "node:fs/promises";
import { objectFile, placeObject } from "@/lib/files/store";

/**
 * The files behind the uploaded photo library, for /api/import.
 *
 * A backup archive (Download backup, a .zip) carries the files itself, and
 * the restore takes them from there. A plain JSON backup — every backup made
 * before the archive — carries the rows only. For those, and for a file an
 * archive lacks, the files may still be on this server's disk (FILES_DIR,
 * `family-photos/<family id>/…`): a restore on the same server, or on one the
 * old server's files folder was copied to, finds them under the backup's
 * family and links them in under the restored family's own keys. A photo
 * whose file is nowhere is left out, and the restore says how many. That is
 * every photo of a family that was deleted on this server: its files are
 * deleted with it, so only its .zip backup brings them back.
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
 *    a family deleted before #705 left (since then a deleted family's files
 *    go with it: lib/files/sweep.ts removeFamilyFiles), and a hand-made
 *    backup naming that family's id must not pull it out.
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
  if (!from || !objectFile(PHOTO_BUCKET, toKey, root)) return false;
  try {
    if (!(await stat(from)).isFile()) return false;
  } catch {
    return false;
  }
  return (await placeObject(PHOTO_BUCKET, toKey, from)) === "placed";
}

