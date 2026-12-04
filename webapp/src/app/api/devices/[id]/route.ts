import { NextRequest, NextResponse } from "next/server";
import { DEVICE_SELECT } from "@/lib/device-columns";
import { createAdminClient } from "@/lib/db/server";
import { requireSession } from "@/lib/require-session";
import { requireSettingsUnlock } from "@/lib/settings-pin";
import { UUID } from "@/lib/home/action-requests";
import { parseDeviceOwner } from "@/lib/device-owner";
import { apiError, logApiError } from "@/lib/api-error";

export const dynamic = "force-dynamic";

/**
 * PATCH /api/devices/[id]  body: { person_id: <uuid> | null }
 *
 * Who a device belongs to (RFC-017 §8.2): a person of the family, or nobody.
 * A non-kiosk device that belongs to a child with a creature opens on that
 * child's Rewards page (lib/device-owner.ts, startRouteFor).
 *
 * A parent's setting, behind the settings PIN like the rest of Settings ->
 * Devices -- and the only way to write it: the browser roles hold no INSERT
 * or UPDATE privilege on devices.person_id
 * (migrations/077_device_owner.sql), so a child's own phone cannot hand
 * itself to a sibling, or to nobody, by writing the column directly.
 *
 * The device and the person must both be the session's family's, and the
 * person not in the recycle bin. Answers with the whole device row, which the
 * screen puts in its store when it is the device it runs on.
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "body must be JSON" }, { status: 400 });
  }
  const parsed = parseDeviceOwner(body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  const locked = await requireSettingsUnlock(auth.session);
  if (locked) return locked;
  if (!UUID.test(id)) return NextResponse.json({ error: "not found" }, { status: 404 });

  const familyId = auth.session.familyId;
  const db = createAdminClient() as any;

  if (parsed.personId !== null) {
    const { data: person, error: personErr } = await db
      .from("people")
      .select("id")
      .eq("id", parsed.personId)
      .eq("family_id", familyId)
      .is("deleted_at", null)
      .maybeSingle();
    if (personErr) {
      await logApiError("devices/owner", personErr);
      return apiError("could not look the person up", "internal_error");
    }
    if (!person) return NextResponse.json({ error: "unknown_person" }, { status: 404 });
  }

  const { data, error } = await db
    .from("devices")
    .update({ person_id: parsed.personId })
    .eq("id", id)
    .eq("family_id", familyId)
    .select(DEVICE_SELECT)
    .maybeSingle();
  if (error) {
    await logApiError("devices/owner", error);
    return apiError("could not save who this screen belongs to", "internal_error");
  }
  if (!data) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ device: data });
}

/**
 * DELETE /api/devices/[id]
 *
 * Removes a device from the family. Its sessions go with it
 * (device_sessions cascades on the device), so that screen is signed out and
 * shows that it was removed the next time it asks for its session.
 *
 * Behind the settings PIN like the rest of Settings -> Devices, and the only
 * way to do it: the browser roles hold no DELETE privilege on devices
 * (migrations/116_device_removal_server_only.sql), so a child's phone cannot
 * sign the kitchen display out. One exception: a device that is not a wall
 * screen removing itself ("Leave family" in Settings) needs no PIN, as it
 * never did -- it signs out nobody but the screen it is asked on. A wall
 * screen (is_kiosk) leaving asks for the PIN like removing it from another
 * screen does, since it is the family's screen, not one person's. Whether it
 * is one is read from its own row, never from the request.
 *
 * The device must be the session's family's; any other id is a 404, asked
 * after the PIN, so the answer without it says nothing about which ids exist.
 */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  const db = createAdminClient() as any;
  const self = auth.session.deviceId !== null && auth.session.deviceId.toLowerCase() === id.toLowerCase();
  let needsPin = !self;
  if (self) {
    const { data: own, error: ownErr } = await db
      .from("devices")
      .select("is_kiosk")
      .eq("id", id)
      .eq("family_id", auth.session.familyId)
      .maybeSingle();
    if (ownErr) {
      await logApiError("devices/remove", ownErr);
      return apiError("could not look this screen up", "internal_error");
    }
    needsPin = own?.is_kiosk === true;
  }
  if (needsPin) {
    const locked = await requireSettingsUnlock(auth.session);
    if (locked) return locked;
  }
  if (!UUID.test(id)) return NextResponse.json({ error: "not found" }, { status: 404 });

  const { data, error } = await db
    .from("devices")
    .delete()
    .eq("id", id)
    .eq("family_id", auth.session.familyId)
    .select("id");
  if (error) {
    await logApiError("devices/remove", error);
    return apiError("could not remove the screen", "internal_error");
  }
  if (!data || data.length === 0) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ removed: true });
}
