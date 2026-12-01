import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/lib/require-session";
import { PIN_FORMAT, familyHasPin, verifySettingsPin } from "@/lib/settings-pin";

// The desktop app's own PIN prompt (RFC-025 §5.4): on a wall screen the app
// menu, quitting, leaving fullscreen and changing the server are behind the
// family's Settings PIN. The app asks here itself, with the dashboard's
// session cookie and only after the server proved its identity key; the page
// never sees the PIN. A correct PIN does not unlock Settings for the session:
// it opens the app's menu, nothing in the webapp.
//
// GET              → { set: boolean }
// POST { pin }     → { result: "valid" | "invalid" | "none" | "rate-limited" }
//
// Same check and same rate limit as /api/pin (lib/settings-pin.ts), so the
// app's prompt is not a second, separate budget of guesses.

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;
  try {
    return NextResponse.json({ set: await familyHasPin(auth.session.familyId) }, { headers: NO_STORE });
  } catch (err) {
    // Fail closed: the app keeps asking for the PIN it knows of.
    console.error("desktop pin: failed to read PIN status:", err);
    return NextResponse.json({ error: "unavailable" }, { status: 503, headers: NO_STORE });
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;
  const body = await request.json().catch(() => null);
  const pin = body?.pin;
  if (typeof pin !== "string" || pin.length > 32) {
    return NextResponse.json({ error: "pin is required" }, { status: 400, headers: NO_STORE });
  }
  try {
    const familyId = auth.session.familyId;
    if (!(await familyHasPin(familyId))) {
      return NextResponse.json({ result: "none" }, { headers: NO_STORE });
    }
    // Anything but four digits is simply wrong, and counts as a guess.
    const result = await verifySettingsPin(familyId, PIN_FORMAT.test(pin) ? pin : "x");
    return NextResponse.json(
      { result: result === "rate_limited" ? "rate-limited" : result },
      { headers: NO_STORE },
    );
  } catch (err) {
    console.error("desktop pin: verify failed:", err);
    return NextResponse.json({ error: "unavailable" }, { status: 503, headers: NO_STORE });
  }
}
