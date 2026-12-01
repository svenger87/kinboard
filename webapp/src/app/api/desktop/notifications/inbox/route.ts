import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/db/server";
import { requireSession } from "@/lib/require-session";
import { desktopTargetActive } from "@/lib/notifications/desktop-target";
import { desktopOutbox, type DesktopNotification } from "@/lib/notifications/desktop-outbox";
import { inboxWait, safeDesktopPath } from "@/lib/notifications/desktop";

// The desktop app's inbox (RFC-025 §14): what the notification pipeline
// queued for this device, handed out once. The app calls it itself, with the
// dashboard's session cookie and only after the server proved its identity
// key (desktop/src-tauri/src/notify.rs), the way it reports presence.
//
// GET ?wait=N  -> { enabled, notifications: [{ id, title, body, url, tag, created_at }] }
//
// With nothing waiting, the request is held up to N seconds (at most 25) and
// answers as soon as something is queued for the device. `enabled: false`
// when the device has not switched notifications on in the app (or switched
// them off): the app then stops asking until it is told otherwise.
//
// The device and the family come from the session. A revoked session or a
// removed device gets 401 (requireSession); a device of another family
// cannot name this one.

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

function wire(n: DesktopNotification) {
  return { id: n.id, title: n.title, body: n.body, url: safeDesktopPath(n.url), tag: n.tag, created_at: n.created_at };
}

export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;
  const { familyId, deviceId } = auth.session;
  if (!deviceId) return NextResponse.json({ error: "no device" }, { status: 403, headers: NO_STORE });

  try {
    if (!(await desktopTargetActive(createAdminClient(), familyId, deviceId))) {
      return NextResponse.json({ enabled: false, notifications: [] }, { headers: NO_STORE });
    }
    const outbox = desktopOutbox();
    let found = await outbox.claim(familyId, deviceId);
    const wait = inboxWait(request.nextUrl.searchParams.get("wait"));
    if (found.length === 0 && wait > 0) {
      await outbox.waitFor(deviceId, wait * 1000, request.signal);
      // A caller that went away while waiting would lose what is claimed now.
      if (request.signal.aborted) return new NextResponse(null, { status: 204, headers: NO_STORE });
      found = await outbox.claim(familyId, deviceId);
    }
    return NextResponse.json({ enabled: true, notifications: found.map(wire) }, { headers: NO_STORE });
  } catch (err) {
    console.error("desktop notifications: inbox failed:", err);
    return NextResponse.json({ error: "unavailable" }, { status: 503, headers: NO_STORE });
  }
}
