import { after, NextRequest, NextResponse } from "next/server";
import { LOCALE_COOKIE, SUPPORTED_LOCALES, isSupportedLocale } from "@/i18n/locales";
import { createAdminClient } from "@/lib/db/server";
import { familyMatchesSession, requireSession } from "@/lib/require-session";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { liveSchoolSyncDeps } from "@/lib/school-sync/live";
import { syncAfterLanguageChange } from "@/lib/school-sync/reconcile";
import { syncLimited } from "@/lib/school-sync/limit";

const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

// Two things happen here, and only one of them is family data.
//
// Setting the locale cookie is a per-browser preference and stays open — the
// language switcher is on /join, before anyone has a family or a session, and
// making it 401 there would leave a visitor unable to read the page they are
// trying to join from. Writing the family's stored locale is family data, so
// naming a family requires a session for it.
//
// The family's language (pushes, assistants, holiday names) is its own
// setting since RFC-015 §4.1. Before, the last device to switch language set
// it, so one French phone turned the kitchen's pushes French. Now:
//   { locale, familyId }               this device's language (the cookie); the
//                                      family's too, but only if it has none yet
//   { locale, familyId, family: true } the family's language, from Settings →
//                                      Language; this device's cookie stays
export async function POST(request: NextRequest) {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json(
      { error: "invalid json body" },
      { status: 400 },
    );
  }

  const body = payload as { locale?: unknown; familyId?: unknown; family?: unknown } | null;
  const locale = body?.locale;
  if (!isSupportedLocale(locale)) {
    return NextResponse.json(
      { error: "unsupported locale", supported: SUPPORTED_LOCALES },
      { status: 400 },
    );
  }

  const familyId = typeof body?.familyId === "string" ? body.familyId : null;
  const forFamily = body?.family === true;
  if (forFamily && !familyId) {
    return NextResponse.json({ error: "familyId is required for the family language" }, { status: 400 });
  }
  if (familyId) {
    const auth = await requireSession(request);
    if (!auth.ok) return auth.response;
    if (!familyMatchesSession(auth.session, familyId)) {
      return NextResponse.json({ error: "not authenticated" }, { status: 401 });
    }

    // Persist so server-side contexts with no request cookie (crons, push
    // payload generation) can resolve the family's language. A device switch
    // is best-effort: a failure here shouldn't block the cookie-based locale
    // switch the user is actively waiting on — the cookie path below must
    // never fail, even if familyId is stale (e.g. a device cookie surviving
    // a family deletion/reset). The family control reports its failure.
    try {
      const supabase = createAdminClient();
      const { count } = await (supabase as any)
        .from("families")
        .select("id", { count: "exact", head: true })
        .eq("id", familyId);
      if (count) {
        // A device switch only fills in a family that has no language yet;
        // the family control always writes. Either way `written` is the rows
        // actually changed, so school holidays are only fetched again when
        // the family's language did change.
        const { data: written, error } = await (supabase as any)
          .from("settings")
          .upsert(
            { family_id: familyId, key: SETTINGS_KEYS.locale, value: locale },
            { onConflict: "family_id,key", ignoreDuplicates: !forFamily },
          )
          .select("family_id");
        if (error) throw error;
        // Synced school holidays are named in the family's language. Fetch
        // them again in the new one -- after the response, so the switch is
        // never held up by OpenHolidays (up to ten seconds). Whatever this
        // does not fetch (rate-limited, failing) the next daily cron run
        // does: the recorded language no longer matches.
        if (written?.length) {
          after(async () => {
            try {
              await syncAfterLanguageChange(familyId, locale, liveSchoolSyncDeps(), () => syncLimited(familyId));
            } catch (err) {
              console.error("[api/locale] Failed to re-sync school holidays in the new language:", err);
            }
          });
        }
      } else if (forFamily) {
        return NextResponse.json({ error: "no such family" }, { status: 404 });
      }
    } catch (error) {
      console.error("[api/locale] Failed to persist family locale setting:", error);
      if (forFamily) return NextResponse.json({ error: "could not save the family language" }, { status: 500 });
    }
  }

  if (forFamily) return NextResponse.json({ locale, family: true });

  const response = NextResponse.json({ locale });
  response.cookies.set(LOCALE_COOKIE, locale, {
    path: "/",
    maxAge: ONE_YEAR_SECONDS,
    sameSite: "lax",
  });
  return response;
}
