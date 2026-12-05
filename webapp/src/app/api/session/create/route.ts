import { NextRequest, NextResponse } from "next/server";
import { toClientDevice } from "@/lib/device-columns";
import { createAdminClient } from "@/lib/db/server";
import { createSession } from "@/lib/session";
import { setSessionCookie } from "@/lib/session-cookie";
import { mintFamilyToken } from "@/lib/family-jwt";
import { hitLimit, hitAnonymousLimit, sessionAttemptLimit, clientBucket } from "@/lib/rate-limit";
import { insertFamilyWithRegion } from "@/lib/family-create";
import { countFamilies, newFamiliesAllowedByEnv, newFamilyRefusal } from "@/lib/family-gate";

export const dynamic = "force-dynamic";

/**
 * Create a family, register this device as its first, and start a session.
 *
 * The counterpart to /api/session/join, and it has to move server-side for
 * the same reason: with row-level security on, `anon` cannot insert into
 * `families` — the policy checks a family claim the caller doesn't have yet,
 * and couldn't have, since the family doesn't exist.
 *
 * Without this, a fresh install could not get past its own first screen.
 */
export async function POST(request: NextRequest) {
  let body: { familyName?: string; deviceName?: string; hardwareId?: string; fingerprint?: string };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid body" }, { status: 400 });
  }

  const familyName = body.familyName?.trim();
  const hardwareId = body.hardwareId?.trim();

  if (!familyName || !hardwareId) {
    return NextResponse.json({ error: "familyName and hardwareId are required" }, { status: 400 });
  }

  // Creating a family inserts a families + devices + device_sessions row and
  // burns join-code generation. Tighter than join: nobody legitimately creates
  // families in a loop.
  const ip = clientBucket(request);
  const limit = hitAnonymousLimit(`create:ip:${ip}`, sessionAttemptLimit(5), 60_000);
  const globalLimit = hitLimit("global:create", sessionAttemptLimit(30), 60_000);
  if (limit.limited || globalLimit.limited) {
    return NextResponse.json(
      { error: "too many attempts, slow down" },
      { status: 429, headers: { "Retry-After": String(Math.ceil(Math.max(limit.retryAfterMs, globalLimit.retryAfterMs) / 1000)) } },
    );
  }

  const supabase = createAdminClient();

  // A second family only by the operator's opt-in (lib/family-gate.ts): on a
  // server reachable from the internet this route answers anyone.
  const refusal = newFamilyRefusal(await countFamilies(supabase));
  if (refusal) return NextResponse.json(refusal.body, { status: refusal.status });

  // The family and its "no holiday region yet" row (RFC-014 §4.2), or
  // neither: see insertFamilyWithRegion for why one never exists alone.
  const created = await insertFamilyWithRegion(supabase, familyName);
  if ("error" in created) {
    return NextResponse.json({ error: created.error }, { status: 500 });
  }
  const { family } = created;

  // From here on a failure takes the family away again. Left behind, it is a
  // family whose join code nobody ever saw, and on a household's server it
  // closes the new-family gate for good: the next try is refused because
  // "this server already has a family". delete_family, as everywhere a family
  // is removed, so the recycle bin's triggers let the cascades through (#344).
  const abandon = async (why: string) => {
    console.error(`[session/create] ${why}; removing the new family again`);
    const { error } = await supabase.rpc("delete_family", { p_family_id: family.id });
    if (error) console.error("[session/create] could not remove the new family:", error.message);
  };

  // Counting and inserting are two requests, so two first screens at once
  // both count none and both insert. With the gate closed only the older of
  // the two may stay: whichever finds another family before its own steps
  // back. A check that cannot be made refuses, as the count does.
  if (!newFamiliesAllowedByEnv()) {
    const { data: first, error: firstError } = await supabase
      .from("families")
      .select("id")
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(1);
    const firstId = (first as { id: string }[] | null)?.[0]?.id;
    if (firstError || firstId !== family.id) {
      await abandon(firstError ? `could not confirm it is the first family: ${firstError.message}` : "another family was created first");
      const refusal = newFamilyRefusal(null)!;
      return NextResponse.json(refusal.body, { status: refusal.status });
    }
  }

  const userAgent = request.headers.get("user-agent");

  const { data: device, error: deviceError } = await supabase
    .from("devices")
    .insert({
      family_id: family.id,
      name: body.deviceName?.trim() || "First device",
      hardware_id: hardwareId,
      fingerprint: body.fingerprint ?? null,
      user_agent: userAgent,
    })
    .select()
    .single();

  if (deviceError) {
    await abandon(`could not register the device: ${deviceError.message}`);
    return NextResponse.json({ error: "could not register device" }, { status: 500 });
  }

  let sessionToken: string;
  try {
    sessionToken = await createSession({
      familyId: family.id,
      deviceId: (device as { id: string }).id,
      userAgent,
    });
  } catch (err) {
    await abandon(err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: "could not start a session" }, { status: 500 });
  }
  // Best effort, same as the join route: a token that can't be minted must not
  // stop a family being created.
  let familyToken: { token: string; expiresAt: number } | null = null;
  try {
    familyToken = mintFamilyToken(family.id, (device as { id: string }).id);
  } catch (err) {
    console.error("[session/create] could not mint a family token:", err);
  }

  const response = NextResponse.json(
    {
      family,
      device: toClientDevice(device as Record<string, unknown>),
      token: familyToken?.token ?? null,
      expiresAt: familyToken?.expiresAt ?? null,
    },
    { headers: { "Cache-Control": "no-store, private" } },
  );

  setSessionCookie(request, response.cookies, sessionToken);

  return response;
}
