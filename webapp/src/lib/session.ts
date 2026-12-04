import { createHash, randomBytes } from "node:crypto";
import { createAdminClient } from "@/lib/db/server";

/**
 * Server-issued device sessions.
 *
 * What this replaces: the app kept its family and device in
 * `tiedenwerk-family`, a cookie written client-side by
 * `document.cookie` holding the Zustand store as JSON. Not HttpOnly, not
 * signed, and — more to the point — never read by the server at all. API
 * routes took `family_id` from the query string and trusted it, so the UUID
 * in every URL was the only thing protecting a family's data, on an instance
 * published to the internet.
 *
 * A session here is a random 256-bit token. The client holds the plaintext in
 * an HttpOnly cookie; the database holds only its SHA-256. A dump of
 * device_sessions therefore doesn't yield a working session, for the same
 * reason password hashes exist.
 *
 * Sessions live in a table rather than being stateless (a signed JWT) because
 * revocation is the point: a hosted service has to be able to sign one device
 * out. Statelessness would trade that away for a lookup we can afford.
 */

// The cookie's name (and its old name, until 2.0), lifetime and attributes
// live in lib/session-cookie.ts, which the proxy can import.
import { SESSION_MAX_AGE_SECONDS } from "@/lib/session-cookie";
export {
  SESSION_COOKIE,
  LEGACY_SESSION_COOKIES,
  SESSION_MAX_AGE_SECONDS,
  sessionCookieOptions,
  sessionTokenFrom,
  hasSessionCookie,
  requestIsSecure,
} from "@/lib/session-cookie";

/** Only refresh last_used_at this often — it's a heartbeat, not an access log. */
const LAST_USED_REFRESH_MS = 60 * 60 * 1000;

export interface SessionContext {
  familyId: string;
  deviceId: string | null;
  sessionId: string;
  /**
   * Until when this device may change protected settings without entering
   * the PIN again (lib/settings-pin.ts, RFC-010 §3.5). Null when it never
   * unlocked, or the PIN was removed.
   */
  settingsUnlockedUntil: string | null;
}

/** SHA-256, hex. What the database stores. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Mint a session and return the plaintext token — the only time it exists in
 * readable form. The caller must set it as a cookie and then forget it.
 */
export async function createSession(params: {
  familyId: string;
  /**
   * Required. A session with no device is one that deleting the device can
   * never reach — the foreign key cascades, and a null has nothing to cascade
   * from. Both callers register the device first, so this only ever documents
   * what they already do.
   */
  deviceId: string;
  userAgent?: string | null;
}): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const supabase = createAdminClient();

  const expiresAt = new Date(Date.now() + SESSION_MAX_AGE_SECONDS * 1000);

  const { error } = await supabase.from("device_sessions").insert({
    token_hash: hashToken(token),
    family_id: params.familyId,
    device_id: params.deviceId,
    expires_at: expiresAt.toISOString(),
    user_agent: params.userAgent ?? null,
  });
  if (error) throw new Error(`could not create session: ${error.message}`);

  return token;
}

/**
 * What a presented token amounts to.
 *
 *  - `valid`: a live session, with its family.
 *  - `none`: no token was presented at all.
 *  - `ended`: a token was presented and is not a session (any more): unknown,
 *    revoked, expired, or its device removed — the device was signed out.
 *  - `error`: the lookup itself failed, so nothing is known. Not the same as
 *    `ended`: a screen told it was signed out over a database hiccup leaves
 *    its family for the join page (/api/session/token tells the two apart).
 */
export type SessionCheck =
  | { status: "valid"; session: SessionContext }
  | { status: "none" }
  | { status: "ended" }
  | { status: "error" };

export async function checkSession(token: string | undefined): Promise<SessionCheck> {
  if (!token) return { status: "none" };

  const supabase = createAdminClient();
  let data: unknown;
  try {
    const result = await supabase
      .from("device_sessions")
      .select("id, family_id, device_id, expires_at, revoked_at, last_used_at, settings_unlocked_until")
      .eq("token_hash", hashToken(token))
      .maybeSingle();
    if (result.error) {
      console.error("[session] could not check a session:", result.error.message);
      return { status: "error" };
    }
    data = result.data;
  } catch (err) {
    console.error("[session] could not check a session:", err instanceof Error ? err.message : err);
    return { status: "error" };
  }

  if (!data) return { status: "ended" };

  const row = data as {
    id: string;
    family_id: string;
    device_id: string | null;
    expires_at: string;
    revoked_at: string | null;
    last_used_at: string | null;
    settings_unlocked_until: string | null;
  };

  if (row.revoked_at) return { status: "ended" };
  if (new Date(row.expires_at).getTime() <= Date.now()) return { status: "ended" };
  // A session always belongs to a device (both routes that create one register
  // the device first), so a null here means the device was deleted underneath
  // it. The foreign key now cascades, which should make this unreachable —
  // but this is the check that decides whether a credential is good, and
  // "removed from Settings" has to mean signed out even if a row survives.
  if (!row.device_id) return { status: "ended" };

  // Heartbeat, at most hourly, and deliberately not awaited: a failure to
  // record "last seen" must never fail the request it was observing.
  const lastUsed = row.last_used_at ? new Date(row.last_used_at).getTime() : 0;
  if (Date.now() - lastUsed > LAST_USED_REFRESH_MS) {
    void supabase
      .from("device_sessions")
      .update({ last_used_at: new Date().toISOString() })
      .eq("id", row.id)
      .then(undefined, () => {
        /* best effort */
      });
  }

  return {
    status: "valid",
    session: {
      familyId: row.family_id,
      deviceId: row.device_id,
      sessionId: row.id,
      settingsUnlockedUntil: row.settings_unlocked_until ?? null,
    },
  };
}

/**
 * Resolve a token to the family it belongs to, or null.
 *
 * Null covers every failure identically — unknown, revoked, expired, and a
 * lookup that failed — because the caller turns them all into the same 401
 * and there is nothing useful to tell a caller who didn't present a valid
 * session. The one caller that must tell them apart uses checkSession.
 */
export async function verifySession(token: string | undefined): Promise<SessionContext | null> {
  const result = await checkSession(token);
  return result.status === "valid" ? result.session : null;
}

/** Sign one device out. */
export async function revokeSession(sessionId: string): Promise<void> {
  const supabase = createAdminClient();
  await supabase
    .from("device_sessions")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", sessionId);
}

/**
 * Sign every device in a family out — for a lost device, or a join-code
 * rotation. `exceptSessionId` keeps the device doing it signed in. Throws
 * when the update fails: a caller that promised "everyone else is signed
 * out" must not report success when nobody was.
 */
export async function revokeFamilySessions(
  familyId: string,
  options: { exceptSessionId?: string } = {},
): Promise<void> {
  const supabase = createAdminClient();
  let query = supabase
    .from("device_sessions")
    .update({ revoked_at: new Date().toISOString() })
    .eq("family_id", familyId)
    .is("revoked_at", null);
  if (options.exceptSessionId) query = query.neq("id", options.exceptSessionId);
  const { error } = await query;
  if (error) throw new Error(`could not revoke sessions: ${error.message}`);
}
