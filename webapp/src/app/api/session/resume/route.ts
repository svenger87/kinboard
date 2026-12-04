import { createHash, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/db/server";
import { createSession } from "@/lib/session";
import { setSessionCookie } from "@/lib/session-cookie";
import { mintFamilyToken } from "@/lib/family-jwt";
import { reserveAnonymousLimit, reserveLimit, sessionAttemptLimit, clientBucket } from "@/lib/rate-limit";
import { toClientDevice } from "@/lib/device-columns";

/**
 * Sign a recognised device back in, without making anyone find the join code.
 *
 * The other half of /api/session/recognize. It mints a real session — the same
 * one /api/session/join issues — which is what the old client-side version
 * never did: it only filled the browser's store, so even before RLS broke the
 * lookup, a "rejoined" device had no session cookie and no family token.
 *
 * THE TRUST MODEL, STATED PLAINLY
 *
 * The saved random hardware ID is required. A browser fingerprint can be
 * guessed from common device properties, so a device that lost its ID must
 * rejoin with the family code instead of receiving a session here.
 *
 * Rate-limited harder than recognition: this one issues credentials. The
 * same limits as joining, on the same terms (api/session/join): per client
 * (an IPv6 client per /64), and install-wide on failures only, so a stranger
 * cannot spend the budget a returning screen needs.
 *
 * An unknown device and a wrong hardware id get the same answer: telling them
 * apart would tell an anonymous caller which device ids exist.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ResumeBody {
  device_id?: string;
  hardware_id?: string;
}

export async function POST(request: NextRequest) {
  // Slots taken before any lookup, given back when it was not a failed
  // guess (api/session/join explains why, and the arithmetic).
  const bySource = reserveAnonymousLimit(`resume:${clientBucket(request)}`, sessionAttemptLimit(10), 60_000);
  if (bySource.limited) {
    return NextResponse.json({ error: "too many requests" }, { status: 429 });
  }
  const global = reserveLimit("global:resume-failed", sessionAttemptLimit(100), 60_000);
  if (global.limited) {
    bySource.refund();
    return NextResponse.json({ error: "too many requests" }, { status: 429 });
  }
  const notAGuess = () => {
    bySource.refund();
    global.refund();
  };

  let body: ResumeBody;
  try {
    body = (await request.json()) as ResumeBody;
  } catch {
    body = {};
  }

  const deviceId = body.device_id?.trim();
  const hardwareId = body.hardware_id?.trim();

  if (!deviceId || !hardwareId) {
    notAGuess();
    return NextResponse.json(
      { error: "device_id and hardware_id are required" },
      { status: 400 },
    );
  }

  // Not a uuid: no such device, said the same way as any other.
  if (!UUID.test(deviceId)) {
    sameSecret(hardwareId, hardwareId);
    return notRecognised();
  }

  const supabase = createAdminClient();

  const { data: device, error: lookupError } = await supabase
    .from("devices")
    // The whole row on both sides, because `useRestoreSession` writes this
    // response straight into the persisted family store and nothing ever
    // refetches either object. A column left out here is gone from that
    // device until somebody types the family code in again.
    //
    // `families(id, name)` cost a household its join code: Settings renders
    // the family card from the store, so the card came up with their name and
    // a blank where the code belongs. The hand-built device object cost the
    // same wall panel its kiosk mode — `is_kiosk` drives `data-kiosk` on
    // <html>, which is what hides the body scrollbar and drives
    // useReturnToDashboard.
    //
    // A resumed session must be indistinguishable from a fresh join, and
    // /api/session/join returns both rows whole -- the device as the browser
    // may see it (toClientDevice, below). `*` here because the check needs
    // hardware_id, which never leaves the server.
    .select("*, families(*)")
    .eq("id", deviceId)
    .maybeSingle();

  // The database failing is not a wrong guess: said as such, and not counted.
  if (lookupError) {
    notAGuess();
    console.error("[session/resume] could not read the device:", lookupError.message);
    return NextResponse.json({ error: "could not check this device, try again" }, { status: 503 });
  }

  const row = device as unknown as
    | (Record<string, unknown> & {
        id: string;
        name: string;
        family_id: string;
        hardware_id: string | null;
        families: Record<string, unknown> | null;
      })
    | null;

  if (!row?.families) {
    // The same work as a wrong hardware id below, so the time taken does
    // not tell the two apart either.
    sameSecret(hardwareId, hardwareId);
    return notRecognised();
  }

  // The device as the store should hold it: every column the browser may
  // read (lib/device-columns.ts), not fields named here — naming them here is
  // what dropped `is_kiosk` — and never its identifiers.
  const { families: _embeddedFamily, ...deviceRow } = row;

  // The claim has to hold up. A device id on its own is not enough — they are
  // uuids, but they travel in responses, and this endpoint hands out sessions.
  // hardware_id is the secret half: no browser role may read the column
  // (migrations/106_device_identifier_columns.sql) and no response carries
  // it. Compared in constant time, over digests so the lengths match.
  if (!row.hardware_id || !sameSecret(row.hardware_id, hardwareId)) {
    return notRecognised();
  }

  notAGuess();

  const userAgent = request.headers.get("user-agent") ?? null;

  await (supabase as any)
    .from("devices")
    .update({
      last_seen: new Date().toISOString(),
      user_agent: userAgent,
    })
    .eq("id", row.id);

  const sessionToken = await createSession({
    familyId: row.family_id,
    deviceId: row.id,
    userAgent,
  });

  // Same reasoning as /api/session/join: a failure to mint here is an
  // optimisation lost, not a resume denied.
  let familyToken: { token: string; expiresAt: number } | null = null;
  try {
    familyToken = mintFamilyToken(row.family_id, row.id);
  } catch (err) {
    console.error("[session/resume] could not mint a family token:", err);
  }

  const response = NextResponse.json(
    {
      family: row.families,
      device: toClientDevice(deviceRow),
      token: familyToken?.token ?? null,
      expiresAt: familyToken?.expiresAt ?? null,
    },
    { headers: { "Cache-Control": "no-store, private" } },
  );

  setSessionCookie(request, response.cookies, sessionToken);

  return response;
}

function sameSecret(a: string, b: string): boolean {
  const digest = (v: string) => createHash("sha256").update(v, "utf8").digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** One answer for an unknown device and a wrong hardware id; their slots stay spent. */
function notRecognised(): NextResponse {
  return NextResponse.json({ error: "not recognised" }, { status: 401 });
}
