import { NextRequest, NextResponse } from "next/server";
import { DEVICE_SELECT } from "@/lib/device-columns";
import { createAdminClient } from "@/lib/db/server";
import { requireSession } from "@/lib/require-session";
import { requireSettingsUnlock } from "@/lib/settings-pin";
import { UUID } from "@/lib/home/action-requests";
import { parseDisplayPolicyInput } from "@/lib/desktop-display-policy";
import { apiError, logApiError } from "@/lib/api-error";

export const dynamic = "force-dynamic";

/**
 * PUT /api/devices/[id]/display  body: { display_policy: {…} | null }
 *
 * A wall screen's display rules (RFC-025 §7.2): at night (display off, the
 * night clock, or as by day; the family's bedtime or own times) and by day
 * (off after N seconds without presence, or always on). null puts the device
 * back on the defaults (lib/desktop-display-policy.ts). The webapp on that
 * screen hands the result to the desktop app.
 *
 * A parent's setting, behind the settings PIN like the rest of Settings ->
 * Devices, and the only way to write it: the browser roles hold no INSERT or
 * UPDATE privilege on devices.display_policy
 * (migrations/099_device_display_policy.sql), so one screen cannot switch
 * another's display off. The device must be the session's family's. Answers
 * with the whole device row.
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
  if (!body || typeof body !== "object" || Array.isArray(body) || !("display_policy" in body)) {
    return NextResponse.json({ error: "display_policy required" }, { status: 400 });
  }
  const extra = Object.keys(body).find((k) => k !== "display_policy");
  if (extra) return NextResponse.json({ error: `unknown field: ${extra}` }, { status: 400 });
  const parsed = parseDisplayPolicyInput((body as { display_policy: unknown }).display_policy);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  const locked = await requireSettingsUnlock(auth.session);
  if (locked) return locked;
  if (!UUID.test(id)) return NextResponse.json({ error: "not found" }, { status: 404 });

  const familyId = auth.session.familyId;
  const db = createAdminClient() as any;
  const { data, error } = await db
    .from("devices")
    .update({ display_policy: parsed.policy })
    .eq("id", id)
    .eq("family_id", familyId)
    .select(DEVICE_SELECT)
    .maybeSingle();
  if (error) {
    await logApiError("devices/display", error);
    return apiError("could not save the display settings", "internal_error");
  }
  if (!data) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ device: data });
}
