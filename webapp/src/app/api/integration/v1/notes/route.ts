import { NextRequest, NextResponse } from "next/server";
import { withIntegrationAuth } from "@/lib/integration-route";
import { createAdminClient } from "@/lib/db/server";
import { logApiError } from "@/lib/api-error";
import { takePage } from "@/lib/integration-page";

/** The most notes one read returns, newest first. */
export const NOTES_LIMIT = 100;

export const dynamic = "force-dynamic";

/**
 * A bounded, newest-first view for assistants; deleted notes stay hidden.
 * `has_more` says when there were more than NOTES_LIMIT. Each note carries
 * its `kind`: a `drawn` note (migration 108) is handwriting, and its
 * `content` is empty by construction rather than a blank note.
 *
 * Its own scope rather than `family:read`: notes hold whatever a family writes
 * down, and every Home Assistant token already carries `family:read`. Folding
 * notes into it would hand all of those tokens the household's notes without
 * anyone having ticked a box.
 */
export async function GET(request: NextRequest) {
  return withIntegrationAuth(request, "notes:read", async (context) => {
    try {
      const supabase = createAdminClient();
      const { data, error } = await (supabase as any)
        .from("notes")
        .select("id, content, kind, pinned, person_id, created_at, updated_at")
        .eq("family_id", context.familyId)
        .is("deleted_at", null)
        .order("created_at", { ascending: false })
        .order("id", { ascending: true })
        .limit(NOTES_LIMIT + 1);

      if (error) throw error;
      const page = takePage(data, NOTES_LIMIT);
      return NextResponse.json({ notes: page.rows, has_more: page.has_more });
    } catch (err) {
      await logApiError("integration/notes", err);
      return NextResponse.json({ error: "Could not read notes", code: "internal_error" }, { status: 500 });
    }
  });
}
