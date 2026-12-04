/**
 * Saving the first-run people step, once per person.
 *
 * The step sent everyone at once and waited for all of them. When one
 * request failed the step stayed put, as it should, but the others had
 * already been created, and pressing Continue again created them a second
 * time: a family with three people and one hiccup ended up with five.
 *
 * Here every draft is sent at most once successfully: `saved` holds the ids
 * of the drafts that made it, and a retry sends only the rest.
 */
export interface SaveRoundResult {
  /** Draft ids saved so far, this round included. */
  saved: Set<string>;
  /** What failed this round, for the log. */
  errors: unknown[];
}

export async function saveDraftsOnce<D extends { id: string }>(
  drafts: D[],
  saved: ReadonlySet<string>,
  create: (draft: D) => Promise<unknown>,
): Promise<SaveRoundResult> {
  const pending = drafts.filter((d) => !saved.has(d.id));
  const results = await Promise.allSettled(pending.map((d) => create(d)));
  const next = new Set(saved);
  const errors: unknown[] = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") next.add(pending[i].id);
    else errors.push(r.reason);
  });
  return { saved: next, errors };
}
