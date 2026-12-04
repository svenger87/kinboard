import { NextRequest, NextResponse } from "next/server";
import { DEVICE_SELECT } from "@/lib/device-columns";
import { createAdminClient } from "@/lib/db/server";
import { requireSession } from "@/lib/require-session";
import { requireSettingsUnlock } from "@/lib/settings-pin";
import { UUID } from "@/lib/home/action-requests";
import { apiError, logApiError } from "@/lib/api-error";

export const dynamic = "force-dynamic";

/**
 * PUT /api/devices/[id]/kiosk  body: { is_kiosk: boolean }
 *
 * Whether a device is a wall screen: a kiosk keeps the dashboard whoever it
 * belongs to (lib/device-owner.ts), gets the wall screen's display rules and
 * returns to the dashboard on its own.
 *
 * A parent's setting, behind the settings PIN like the rest of Settings ->
 * Devices, and the only way to write it: the browser roles hold no UPDATE
 * privilege on devices.is_kiosk (migrations/116_device_removal_server_only.sql),
 * so a child's own phone cannot stop being "its own" by calling itself a wall
 * screen, nor switch the kitchen display off being one. The device must be
 * the session's family's. Answers with the whole device row.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "body must be JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || typeof (body as { is_kiosk?: unknown }).is_kiosk !== "boolean") {
    return NextResponse.json({ error: "is_kiosk must be true or false" }, { status: 400 });
  }
  const extra = Object.keys(body).find((k) => k !== "is_kiosk");
  if (extra) return NextResponse.json({ error: `unknown field: ${extra}` }, { status: 400 });
  const isKiosk = (body as { is_kiosk: boolean }).is_kiosk;

  const locked = await requireSettingsUnlock(auth.session);
  if (locked) return locked;
  if (!UUID.test(id)) return NextResponse.json({ error: "not found" }, { status: 404 });

  const db = createAdminClient() as any;
  const { data, error } = await db
    .from("devices")
    .update({ is_kiosk: isKiosk })
    .eq("id", id)
    .eq("family_id", auth.session.familyId)
    .select(DEVICE_SELECT)
    .maybeSingle();
  if (error) {
    await logApiError("devices/kiosk", error);
    return apiError("could not change the wall-screen switch", "internal_error");
  }
  if (!data) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ device: data });
}
