import { NextRequest, NextResponse } from "next/server";
import { logApiError } from "@/lib/api-error";
import { contactsSyncFamilies, syncFamilyContacts } from "@/lib/google-contacts-sync";

export const dynamic = "force-dynamic";

const CRON_SECRET = process.env.CRON_SECRET;

/**
 * Keeps the birthdays of each family's chosen Google Contacts label in its
 * birthday list (#625): every family that switched the sync on and picked a
 * label. Hourly: birthdays change rarely, and Settings has "Sync now" for
 * the moment after a contact was added. One family at a time; one family's
 * failure never stops the run.
 */
export async function POST(request: NextRequest) {
  if (!CRON_SECRET) {
    return NextResponse.json({ error: "Server misconfigured" }, { status: 500 });
  }
  const authHeader = request.headers.get("authorization");
  if (!authHeader || authHeader !== `Bearer ${CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let families: string[];
  try {
    families = await contactsSyncFamilies();
  } catch (err) {
    await logApiError("cron/google-contacts", err);
    return NextResponse.json({ error: "Database error" }, { status: 500 });
  }

  const counts = { families: families.length, synced: 0, failed: 0, skipped: 0, added: 0, updated: 0 };
  for (const familyId of families) {
    try {
      const outcome = await syncFamilyContacts(familyId);
      if (outcome.status === "synced") {
        counts.synced++;
        counts.added += outcome.counts.added;
        counts.updated += outcome.counts.updated;
      } else if (outcome.status === "off") {
        counts.skipped++;
      } else {
        counts.failed++;
      }
    } catch (err) {
      counts.failed++;
      await logApiError("cron/google-contacts", err);
    }
  }
  return NextResponse.json({ ...counts, timestamp: new Date().toISOString() });
}
