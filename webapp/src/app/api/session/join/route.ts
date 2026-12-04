import { NextRequest, NextResponse } from "next/server";
import { toClientDevice } from "@/lib/device-columns";
import { createAdminClient } from "@/lib/db/server";
import { createSession } from "@/lib/session";
import { setSessionCookie } from "@/lib/session-cookie";
import { mintFamilyToken } from "@/lib/family-jwt";
import { hitLimit, hitAnonymousLimit, peekLimit, sessionAttemptLimit, clientBucket } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/**
 * Join a family with its code, and get a session for it.
 *
 * This used to happen in the browser: useJoinFamily read `families` by
 * join_code straight from PostgREST with the anon key. Two things make that
 * untenable.
 *
 * Once row-level security is on, `anon` cannot read `families` at all — by
 * design, since that table holds the join codes. So the lookup has to move to
 * something that can, which means the service role, which means the server.
 *
 * And it should have been here regardless: validating a credential in the
 * client, against a table the client can read wholesale, is not validation.
 * Anyone could list every family and its code.
 *
 * The response sets an HttpOnly session cookie. Nothing the client can read or
 * forge — unlike `tiedenwerk-family`, which is the Zustand store written
 * by document.cookie and was never a credential at all.
 */

export async function POST(request: NextRequest) {
  let body: { joinCode?: string; deviceName?: string; hardwareId?: string; fingerprint?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid body" }, { status: 400 });
  }

  const joinCode = body.joinCode?.trim().toUpperCase();
  const hardwareId = body.hardwareId?.trim();

  if (!joinCode || !hardwareId) {
    return NextResponse.json({ error: "joinCode and hardwareId are required" }, { status: 400 });
  }

  // Brute force and resource exhaustion both live here: the code space is
  // large but the endpoint was unmetered, and every successful join writes a
  // device and a session row. Cap attempts per client IP, and — because IP is
  // spoofable in x-forwarded-for — also cap per hardware id, which the request
  // supplies but which a single attacker cannot fan out cheaply.
  //
  // The install-wide cap counts wrong codes only, and is looked at before
  // the lookup but spent after it failed: a device joining with the right
  // code never uses any of it. It bounds guessing from many addresses at
  // once: a join code is 6 characters of 32, 32^6 = 1,073,741,824 codes, and
  // at most 100 wrong ones a minute is 144,000 a day, so about 0.013% of the
  // codes a day across every source together. One source can spend at most
  // its own 10 a minute (an IPv6 client counts per /64, clientBucket), so
  // locking the household out takes at least ten sources at once, not one.
  const source = clientBucket(request);
  const byIp = hitAnonymousLimit(`join:ip:${source}`, sessionAttemptLimit(10), 60_000);
  const byHw = hitAnonymousLimit(`join:hw:${hardwareId}`, sessionAttemptLimit(10), 60_000);
  const globalLimit = peekLimit("global:join-failed", sessionAttemptLimit(100), 60_000);
  if (byIp.limited || byHw.limited || globalLimit.limited) {
    const retryAfter = Math.ceil(Math.max(byIp.retryAfterMs, byHw.retryAfterMs, globalLimit.retryAfterMs) / 1000);
    return NextResponse.json(
      { error: "too many attempts, slow down" },
      { status: 429, headers: { "Retry-After": String(retryAfter) } },
    );
  }

  const supabase = createAdminClient();

  const { data: familyRow, error: familyError } = await supabase
    .from("families")
    .select("*")
    .eq("join_code", joinCode)
    .maybeSingle();

  // One message for "no such code" and "expired code" alike: telling them
  // apart would confirm which codes exist to someone guessing.
  const rejected = NextResponse.json({ error: "invalid join code" }, { status: 401 });

  // A database error is not a wrong guess and spends nothing.
  if (familyError) return rejected;
  if (!familyRow) {
    hitLimit("global:join-failed", sessionAttemptLimit(100), 60_000);
    return rejected;
  }

  const family = familyRow as { id: string; join_code_expires_at: string | null };
  if (
    family.join_code_expires_at != null &&
    new Date(family.join_code_expires_at).getTime() < Date.now()
  ) {
    hitLimit("global:join-failed", sessionAttemptLimit(100), 60_000);
    return rejected;
  }

  // Re-joining from a device we already know keeps its row rather than
  // accumulating a new one per join.
  const { data: existing } = await supabase
    .from("devices")
    .select("*")
    .eq("family_id", family.id)
    .eq("hardware_id", hardwareId)
    .maybeSingle();

  const userAgent = request.headers.get("user-agent");
  let device: { id: string } & Record<string, unknown> | null = null;

  if (existing) {
    const row = existing as { id: string } & Record<string, unknown>;
    await supabase
      .from("devices")
      .update({ last_seen: new Date().toISOString(), fingerprint: body.fingerprint ?? null })
      .eq("id", row.id);
    device = row;
  } else {
    const { data: created, error: deviceError } = await supabase
      .from("devices")
      .insert({
        family_id: family.id,
        name: body.deviceName?.trim() || "Unknown device",
        hardware_id: hardwareId,
        fingerprint: body.fingerprint ?? null,
        user_agent: userAgent,
      })
      .select()
      .single();
    if (deviceError) {
      return NextResponse.json({ error: "could not register device" }, { status: 500 });
    }
    device = created as { id: string } & Record<string, unknown>;
  }

  if (!device) {
    // Unreachable: both branches above assign it, and the insert path returns
    // early on error. Stated anyway so the type is honest — a session without a
    // device is one no device deletion can ever revoke.
    return NextResponse.json({ error: "could not register device" }, { status: 500 });
  }

  const sessionToken = await createSession({
    familyId: family.id,
    deviceId: device.id,
    userAgent,
  });

  // Saves the client an immediate round trip to /api/session/token — but it is
  // an optimisation, not part of joining. If minting fails (JWT_SECRET absent
  // or mismatched) the session is still valid, and the client will ask
  // /api/session/token separately. Letting this throw would turn a
  // misconfiguration into "nobody can join", which is how it first surfaced.
  let familyToken: { token: string; expiresAt: number } | null = null;
  try {
    familyToken = mintFamilyToken(family.id, device.id);
  } catch (err) {
    console.error("[session/join] could not mint a family token:", err);
  }

  const response = NextResponse.json(
    {
      family: familyRow,
      device: toClientDevice(device),
      token: familyToken?.token ?? null,
      expiresAt: familyToken?.expiresAt ?? null,
    },
    { headers: { "Cache-Control": "no-store, private" } },
  );

  setSessionCookie(request, response.cookies, sessionToken);

  return response;
}
