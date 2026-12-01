import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/db/server";
import { requireSession } from "@/lib/require-session";
import { desktopTargetActive, disableDesktopTarget, enableDesktopTarget } from "@/lib/notifications/desktop-target";
import { desktopOutbox } from "@/lib/notifications/desktop-outbox";

// Notifications in the desktop app (RFC-025 §14), switched on and off from
// Settings -> Notifications inside the app, for this device only: the
// device and the family come from the session, never from the request.
//
// GET     -> { enabled }
// PUT     -> { enabled: true }   this device gets notifications in the app
// DELETE  -> { enabled: false }  and stops; what waited is dropped
//
// The app itself fetches them from ./inbox. This route never hands any out,
// so the page reading its state cannot take one away from the app.

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function noDevice() {
  return NextResponse.json({ error: "no device" }, { status: 403, headers: NO_STORE });
}

export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;
  const { familyId, deviceId } = auth.session;
  if (!deviceId) return noDevice();
  try {
    const enabled = await desktopTargetActive(createAdminClient(), familyId, deviceId);
    return NextResponse.json({ enabled }, { headers: NO_STORE });
  } catch (err) {
    console.error("desktop notifications: read failed:", err);
    return NextResponse.json({ error: "unavailable" }, { status: 503, headers: NO_STORE });
  }
}

export async function PUT(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;
  const { familyId, deviceId } = auth.session;
  if (!deviceId) return noDevice();
  try {
    await enableDesktopTarget(createAdminClient(), familyId, deviceId, request.headers.get("user-agent"));
    return NextResponse.json({ enabled: true }, { headers: NO_STORE });
  } catch (err) {
    console.error("desktop notifications: enable failed:", err);
    return NextResponse.json({ error: "unavailable" }, { status: 503, headers: NO_STORE });
  }
}

export async function DELETE(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;
  const { familyId, deviceId } = auth.session;
  if (!deviceId) return noDevice();
  try {
    await disableDesktopTarget(createAdminClient(), familyId, deviceId);
    // The claim also refuses a device whose row is off; this only tidies up.
    await desktopOutbox().discard(familyId, deviceId).catch((err) => {
      console.error("desktop notifications: discard failed:", err);
    });
    return NextResponse.json({ enabled: false }, { headers: NO_STORE });
  } catch (err) {
    console.error("desktop notifications: disable failed:", err);
    return NextResponse.json({ error: "unavailable" }, { status: 503, headers: NO_STORE });
  }
}
