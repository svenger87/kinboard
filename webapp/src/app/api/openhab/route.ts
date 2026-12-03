import { NextRequest, NextResponse } from "next/server";
import { SECRET_SENTINEL, getMergedSetting } from "@/lib/integration-secrets";
import { familyMatchesSession, requireSession } from "@/lib/require-session";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { testOpenhab, type OpenhabTestResult } from "@/lib/openhab/client";
import type { OpenhabSettings } from "@/types/openhab";

export const dynamic = "force-dynamic";

/**
 * The openHAB connection test — RFC-013 §6.3.
 *
 * Like /api/homeassistant, every request here goes to the household's own
 * openHAB with a credential stored for that family, so each takes a session.
 * Nothing in an answer carries the address's credential or the token: the
 * result is the version, the item count, and whether openHAB answered
 * without any credential at all.
 */

function statusFor(result: Extract<OpenhabTestResult, { ok: false }>): number {
  switch (result.error) {
    case "bad_url":
    case "no_credentials":
      return 400;
    case "unauthorized":
      return 401;
    default:
      return 502;
  }
}

function answer(result: OpenhabTestResult): NextResponse {
  if (result.ok) {
    return NextResponse.json({
      connected: true,
      version: result.version,
      items: result.items,
      open_without_credentials: result.openWithoutCredentials,
    });
  }
  return NextResponse.json({ error: result.error }, { status: statusFor(result) });
}

/** GET: test the stored connection (the settings page's live check). */
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  const familyId = request.nextUrl.searchParams.get("family_id");
  if (!familyId) return NextResponse.json({ error: "family_id is required" }, { status: 400 });
  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }

  const settings = await getMergedSetting<OpenhabSettings>(familyId, SETTINGS_KEYS.openhab);
  if (!settings) return NextResponse.json({ error: "not_configured" }, { status: 409 });
  return answer(await testOpenhab(settings));
}

/**
 * POST: test an address and credential before saving them. Only what the
 * request carries is tested — a sentinel is no credential — because pairing
 * a stored token with an address from the request would send the family's
 * token wherever the request says. Takes a session for the same reason
 * /api/homeassistant's POST does: otherwise it is an open "fetch this URL
 * with this header" service inside the network.
 */
export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  let body: Partial<OpenhabSettings>;
  try {
    body = (await request.json()) as Partial<OpenhabSettings>;
  } catch {
    return NextResponse.json({ error: "invalid body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || typeof body.url !== "string") {
    return NextResponse.json({ error: "bad_url" }, { status: 400 });
  }
  const given = (v: unknown) => (typeof v === "string" && v !== SECRET_SENTINEL ? v : undefined);
  return answer(
    await testOpenhab({
      url: body.url.trim().replace(/\/+$/, ""),
      api_token: given(body.api_token)?.trim(),
      username: given(body.username)?.trim(),
      password: given(body.password),
    }),
  );
}
