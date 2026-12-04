import { NextRequest, NextResponse } from "next/server";
import { checkSession, sessionTokenFrom } from "@/lib/session";
import { mintFamilyToken } from "@/lib/family-jwt";

export const dynamic = "force-dynamic";

/**
 * Hand the browser a family-scoped token for its direct PostgREST connection.
 *
 * This is the hinge between the two halves of the auth model:
 *
 *  - the device session cookie (HttpOnly, server-issued, revocable) proves the
 *    caller belongs to a family;
 *  - the token minted here carries that family as a claim, which is what the
 *    row-level security policies read.
 *
 * The browser can therefore query Supabase directly — which it must, that is
 * how the app is built — without the family id ever being something the client
 * chooses. It gets the family it was issued, or nothing.
 *
 * Deliberately not cacheable: it's a bearer credential with an expiry.
 */
export async function GET(request: NextRequest) {
  const check = await checkSession(sessionTokenFrom(request.cookies));
  // Never let a proxy or the browser keep any of these answers.
  const headers = { "Cache-Control": "no-store, private" };

  // The lookup failed: nothing is known about the session. Said as an error,
  // so the browser keeps the token it has and asks again, rather than as "no
  // session" — which used to send a wall screen to the join page over a
  // database hiccup: no token, queries without one, a family lookup that
  // row-level security answers with nothing, and the guard taking that for a
  // deleted family.
  if (check.status === "error") {
    return NextResponse.json({ error: "session check failed", code: "session_unavailable" }, { status: 503, headers });
  }

  // No session is a normal answer here, not a failure.
  //
  // This endpoint exists to tell a client whether it has one, so 401 would be
  // answering the question with an error. It also meant every anonymous page
  // load — /join in particular — logged a console error, which is noise on a
  // path that is working exactly as intended. The smoke suite caught it.
  //
  // `session` says which kind: "none" when no session cookie came with the
  // request, "revoked" when one did and it is no longer a session — the
  // device was removed in Settings, signed out with the others, or its
  // session ran out. The screen says so in those words (components/auth-guard.tsx).
  if (check.status !== "valid") {
    return NextResponse.json(
      { token: null, expiresAt: null, familyId: null, session: check.status === "none" ? "none" : "revoked" },
      { headers },
    );
  }

  const { token, expiresAt } = mintFamilyToken(check.session.familyId, check.session.deviceId);

  return NextResponse.json({ token, expiresAt, familyId: check.session.familyId, session: "ok" }, { headers });
}
