/**
 * Which stored files rows still name, as migrations/122_stored_file_references.sql
 * reports them: `<bucket>/<key>`, the key as it appears in a URL.
 *
 * The answer decides what the file sweep (lib/files/sweep.ts) may delete, so
 * every doubt counts as "referenced":
 *  - anything that is not a list of strings is no answer at all (null), and
 *    the sweep then deletes nothing;
 *  - a reference is kept both as written in the URL and URL-decoded, the
 *    way the storage route reads it, so either form names the file;
 *  - a reference that is only the beginning of a file's name counts for that
 *    file: the database cuts a URL at the first character no key the app
 *    writes contains, so a key that does contain one comes back shortened,
 *    and shortened is still a prefix.
 */

export type ReferenceSet = ReadonlySet<string>;

/** The references from the database's answer, or null when it is not one. */
export function referenceSet(answer: unknown): ReferenceSet | null {
  if (!Array.isArray(answer)) return null;
  const out = new Set<string>();
  for (const ref of answer) {
    if (typeof ref !== "string") return null;
    if (!ref) continue;
    out.add(ref);
    try {
      out.add(decodeURI(ref));
    } catch {
      // Malformed escapes: the raw form above is what a row holds.
    }
  }
  return out;
}

/** Whether any row names `<bucket>/<key>` (or a beginning of it, see above). */
export function isReferenced(bucket: string, key: string, refs: ReferenceSet): boolean {
  // `refs` holds every reference decoded too (referenceSet), and a stored
  // URL is always encodeURI(key): the plain key is the one to look up.
  const name = `${bucket}/${key}`;
  // Shortest meaningful prefix: the bucket, its slash and one character.
  for (let end = bucket.length + 2; end <= name.length; end++) {
    if (refs.has(name.slice(0, end))) return true;
  }
  return false;
}
