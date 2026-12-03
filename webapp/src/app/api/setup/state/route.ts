import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/db/server";
import { getMergedSetting } from "@/lib/integration-secrets";
import { familyMatchesSession, requireSession } from "@/lib/require-session";
import { parseRegionSetting } from "@/lib/holidays/region";
import { familyHasPin } from "@/lib/settings-pin";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { openhabConnectionFrom } from "@/lib/openhab/client";
import type { OpenhabSettings } from "@/types/openhab";

// Reports how far through setup a family is — which reveals whether a family
// exists at that id, whether it has people and calendars, and whether Home
// Assistant is wired up. Reconnaissance rather than a dump, but it was a
// dump's worth of hints for free.
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  const familyId = request.nextUrl.searchParams.get("family_id");
  if (!familyId) {
    return NextResponse.json({ error: "family_id required" }, { status: 400 });
  }

  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }

  const supabase = createAdminClient();

   
  const sb = supabase as any;

  const [familyR, peopleR, calendarsR, settingsR] = await Promise.all([
    sb.from("families").select("setup_completed").eq("id", familyId).maybeSingle(),
    sb.from("people").select("id", { count: "exact", head: true }).eq("family_id", familyId),
    sb.from("calendars").select("id", { count: "exact", head: true }).eq("family_id", familyId),
    sb.from("settings").select("key, value").eq("family_id", familyId).in("key", ["weather_location", "holiday_region"]),
  ]);

  if (familyR.error) {
    return NextResponse.json({ error: familyR.error.message }, { status: 500 });
  }
  if (peopleR.error) {
    console.error("setup/state: people query failed:", peopleR.error);
    return NextResponse.json({ error: peopleR.error.message }, { status: 500 });
  }
  if (calendarsR.error) {
    // Calendar is a skippable step — treat a failed read as "no calendar"
    // rather than 500ing the whole state read.
    console.error("setup/state: calendars query failed:", calendarsR.error);
  }
  if (settingsR.error) {
    // The batch query covers weather_location and holiday_region — skippable
    // wizard steps read straight from `settings`. Home Assistant's access_token
    // now lives in integration_secrets, so it's fetched separately below
    // via getMergedSetting (server-only, secrets merged in). Log the
    // failure and treat weather as unconfigured rather than 500ing the
    // whole state read; the wizard will surface the step as incomplete
    // and the user can retry by navigating in.
    console.error("setup/state: settings query failed:", settingsR.error);
  }

  const settingsRows = (settingsR.data ?? []) as Array<{ key: string; value: unknown }>;
  const wx = settingsRows.find((s) => s.key === "weather_location")?.value as { city?: string; lat?: number; lon?: number } | undefined;
  const region = parseRegionSetting(settingsRows.find((s) => s.key === "holiday_region")?.value);
  const ha = await getMergedSetting<{ url?: string; access_token?: string }>(familyId, "home_assistant");
  // RFC-013: the step asks "which smart home"; openHAB set up answers it too.
  const openhab = await getMergedSetting<OpenhabSettings>(familyId, SETTINGS_KEYS.openhab);
  const openhabReady = openhabConnectionFrom(openhab) !== null;
  // The settings PIN step (RFC-024 §8). Unknown on a failed read: treated as
  // set, so a wizard never sends anyone to set a PIN that may already exist.
  const hasPin = await familyHasPin(familyId).catch((err) => {
    console.error("setup/state: PIN status failed:", err);
    return true;
  });

  return NextResponse.json({
    setup_completed: !!familyR.data?.setup_completed,
    has_family: !!familyR.data,
    has_holiday_region: region?.chosen === true,
    has_people: (peopleR.count ?? 0) > 0,
    has_calendar: (calendarsR.count ?? 0) > 0,
    has_home_assistant: !!(ha?.url && ha?.access_token) || openhabReady,
    // != null (not truthiness): lat/lon 0 are valid coordinates
    // (equator / prime meridian) now that the wizard can save them.
    has_weather_location: !!(wx?.city || (wx?.lat != null && wx?.lon != null)),
    has_pin: hasPin,
  });
}
