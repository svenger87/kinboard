/**
 * A capped read that says when it was capped.
 *
 * Integration API reads are bounded (a list at 500 items, notes at 100,
 * calendar events at 500), and a bound nobody is told about reads as "that
 * is everything": an assistant answers "you have no task called X" when the
 * task was row 501. So a capped read asks the database for one row more
 * than it returns, and the answer carries `has_more` — the same name
 * GET /events already uses for its pages.
 */
export function takePage<T>(rows: readonly T[] | null | undefined, limit: number): { rows: T[]; has_more: boolean } {
  const all = rows ?? [];
  return { rows: all.slice(0, limit), has_more: all.length > limit };
}
