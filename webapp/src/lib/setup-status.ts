import { newFamiliesAllowedByEnv } from "./family-gate";
import { insecureWanAllowed } from "./transport-guard";

type EnvLike = Record<string, string | undefined>;

/**
 * The body of /api/setup/status (see there) for `count` families (null: the
 * count failed) and whether this request came over plain http from the
 * internet.
 *
 * A failed count says "families exist" (never push anybody into Create unless
 * the database is known to be empty) but leaves newFamiliesAllowed unknown
 * (null): the join page then keeps Create and Restore, and the create route,
 * which fails closed on its own count, decides.
 */
export function setupStatusBody(count: number | null, insecureWan: boolean, env: EnvLike = process.env) {
  const hasFamilies = count === null || count > 0;
  return {
    hasFamilies,
    newFamiliesAllowed: count === null ? null : !hasFamilies || newFamiliesAllowedByEnv(env),
    insecureWan,
    signInRefused: insecureWan && !insecureWanAllowed(env),
  };
}
