/**
 * Which stored files rows still name, as migrations/122_stored_file_references.sql
 * reports them: `<bucket>/<key>`, the key as it appears in a URL.
 *
 * The answer decides what the file sweep (lib/files/sweep.ts) may delete, so
 * every doubt counts as "referenced":
 *  - anything that is not the function's answer is no answer at all (null),
 *    and the sweep then deletes nothing;
 *  - a reference is kept as written in the URL and URL-decoded, the way the
 *    storage route reads it, so either form names the file;
 *  - too long: a reference is also kept up to the first character no key
 *    the app writes contains, and without trailing sentence punctuation, so
 *    `a.webp)` or `a.webp.` still names `a.webp`;
 *  - too short: a reference that is only the beginning of a file's key
 *    counts for that file (isReferenced).
 */

export type ReferenceSet = ReadonlySet<string>;

export interface ReferenceAnswer {
  /** How many families the database holds. */
  families: number;
  /**
   * The families' ids, lower case (migration 123); null from a database that
   * only has 122, which the sweep treats as no answer.
   */
  familyIds: ReadonlySet<string> | null;
  refs: ReferenceSet;
}

/** Characters the app's keys are made of; anything else ends a key. */
const KEY_CHARS = /^[A-Za-z0-9._~%/-]*/;

function forms(ref: string): string[] {
  const out = [ref];
  try {
    out.push(decodeURI(ref));
  } catch {
    // Malformed escapes: the raw form is what a row holds.
  }
  for (const f of [...out]) {
    const slash = f.indexOf("/");
    if (slash > 0) out.push(f.slice(0, slash + 1) + (KEY_CHARS.exec(f.slice(slash + 1))?.[0] ?? ""));
  }
  for (const f of [...out]) out.push(f.replace(/[.,;:!]+$/, ""));
  return out;
}

/** The references from a list of strings, or null when it is not one. */
export function referenceSet(list: unknown): ReferenceSet | null {
  if (!Array.isArray(list)) return null;
  const out = new Set<string>();
  for (const ref of list) {
    if (typeof ref !== "string") return null;
    for (const f of forms(ref)) if (f && f.indexOf("/") > 0) out.add(f);
  }
  return out;
}

/** The database's answer, or null when it is not one. */
export function referenceAnswer(answer: unknown): ReferenceAnswer | null {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return null;
  const { families, family_ids: ids, references } = answer as Record<string, unknown>;
  if (typeof families !== "number" || !Number.isInteger(families) || families < 0) return null;
  let familyIds: Set<string> | null = null;
  if (ids !== undefined) {
    if (!Array.isArray(ids) || ids.length !== families || ids.some((id) => typeof id !== "string")) return null;
    familyIds = new Set((ids as string[]).map((id) => id.toLowerCase()));
  }
  const refs = referenceSet(references);
  return refs ? { families, familyIds, refs } : null;
}

/** Whether any row names `<bucket>/<key>` (or a beginning of it, see above). */
export function isReferenced(bucket: string, key: string, refs: ReferenceSet): boolean {
  // `refs` holds every reference decoded too, and a stored URL is always
  // encodeURI(key): the plain key is the one to look up.
  const name = `${bucket}/${key}`;
  // Shortest meaningful prefix: the bucket, its slash and one character.
  for (let end = bucket.length + 2; end <= name.length; end++) {
    if (refs.has(name.slice(0, end))) return true;
  }
  return false;
}
