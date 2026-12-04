import type { FamilySessionState } from "@/lib/db/family-token";

/**
 * The answer to "is the family this screen has stored still its family?"
 * (useValidateStoredFamily, read by components/auth-guard.tsx).
 *
 *  - `ok`: yes.
 *  - `gone`: the session is good but the family row is not there (a wiped or
 *    restored database).
 *  - `removed`: this device's session ended — removed in Settings, signed out
 *    with the others, or run out. The screen says so and offers to join.
 *  - `signed-out`: no session cookie at all. The guard drops the stored family
 *    quietly and lets the hardware-ID restore try, as on a first visit.
 *  - `null`: not known (offline, a server error). Change nothing; ask again.
 */
export type StoredFamilyCheck = "ok" | "gone" | "removed" | "signed-out" | null;

/**
 * The check when no family token came back. The family lookup is not made:
 * without a token it runs anonymously, and row-level security answers an
 * anonymous read with nothing at all, whether the family exists or not. That
 * empty answer used to be taken for a deleted family, so a database error
 * on the session check signed a wall screen out. Only what the server said
 * about the session counts.
 */
export function checkWithoutToken(state: FamilySessionState): StoredFamilyCheck {
  if (state === "revoked") return "removed";
  if (state === "none") return "signed-out";
  return null;
}

/** Whether the guard shows the "this screen was removed" card for a check. */
export function screenWasRemoved(check: StoredFamilyCheck | undefined): boolean {
  return check === "removed" || check === "gone";
}
