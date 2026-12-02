/**
 * A new family only on a server that has none, unless the operator opts in.
 *
 * /api/session/create and /api/import (a backup restored as a new family)
 * answer anyone who can reach them, which on a server reachable from the
 * internet means anyone at all. A household's server needs exactly one
 * family, made on the first screen of a fresh install; after that, creating
 * another is refused unless TIEDENWERK_ALLOW_NEW_FAMILIES=true (a public demo,
 * or one server shared by several households). Joining an existing family
 * with its code is not affected.
 */

export const NEW_FAMILIES_DISABLED = "new_families_disabled";

export const NEW_FAMILIES_DISABLED_MESSAGE =
  "This server already has a family. Ask them for the join code. " +
  "(To host more than one family on this server, its operator can set TIEDENWERK_ALLOW_NEW_FAMILIES=true.)";

type EnvLike = Record<string, string | undefined>;

export function newFamiliesAllowedByEnv(env: EnvLike = process.env): boolean {
  return (env["TIEDENWERK_ALLOW_NEW_FAMILIES"] ?? "").trim().toLowerCase() === "true";
}

/**
 * The refusal for creating a family when `familyCount` already exist, or null
 * to go ahead. A count that could not be read (null) refuses: guessing "none"
 * would open the gate whenever the database hiccups.
 */
export function newFamilyRefusal(
  familyCount: number | null,
  env: EnvLike = process.env,
): { status: 403; body: { error: string; message: string } } | null {
  if (newFamiliesAllowedByEnv(env) || familyCount === 0) return null;
  return { status: 403, body: { error: NEW_FAMILIES_DISABLED, message: NEW_FAMILIES_DISABLED_MESSAGE } };
}

type CountingClient = {
  from(table: "families"): {
    select(columns: string, options: { count: "exact"; head: true }): PromiseLike<{ count: number | null; error: unknown }>;
  };
};

/** How many families exist, or null when the count failed. */
export async function countFamilies(db: CountingClient): Promise<number | null> {
  try {
    const { count, error } = await db.from("families").select("id", { count: "exact", head: true });
    // No count is an error, not zero: zero opens the gate.
    if (error || typeof count !== "number") return null;
    return count;
  } catch {
    return null;
  }
}
