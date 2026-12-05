import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/db/server";
import { requireCronAuth } from "@/lib/cron-auth";
import { sweepFilesNow } from "@/lib/files/sweep-db";

export const dynamic = "force-dynamic";

/**
 * Empties the recycle bin of everything past its family's retention window.
 *
 * The work is a single `purge_expired()` call rather than a delete per table,
 * because a purge has to run with `kinboard.hard_delete` set for its whole
 * transaction — otherwise each cascaded child hits its own soft-delete trigger,
 * survives, and is left pointing at a parent that no longer exists. PostgREST
 * cannot set a transaction-local GUC, so the sweep lives in the database. It
 * reads `settings.recycle_bin.retentionDays` per family; 0 means keep forever.
 */
export async function POST(request: NextRequest) {
  const denied = await requireCronAuth(request);
  if (denied) return denied;

  const supabase = createAdminClient();

   
  const { data, error } = await supabase.rpc("purge_expired");
  if (error) {
    console.error("[purge-recycle-bin] purge_expired failed:", error);
    return NextResponse.json({ error: "Purge failed" }, { status: 500 });
  }

  const purged = typeof data === "number" ? data : 0;
  if (purged > 0) {
    console.log(`[purge-recycle-bin] purged ${purged} expired row(s)`);
  }

  // The task log (#341) rides along: like the bin, its retention is a
  // family's own setting about its own data -- `task_log.retentionDays`,
  // 90 by default, 0 for good -- applied by one nightly sweep.
  const { data: eventsData, error: eventsError } = await supabase.rpc("purge_todo_events");
  if (eventsError) {
    // Logged, not fatal: the bin was emptied, and failing the job would hide that.
    console.error("[purge-recycle-bin] purge_todo_events failed:", eventsError);
  }
  const purgedEvents = typeof eventsData === "number" ? eventsData : 0;
  if (purgedEvents > 0) {
    console.log(`[purge-recycle-bin] purged ${purgedEvents} task log entr${purgedEvents === 1 ? "y" : "ies"}`);
  }

  // Stored files no row names any more (#705), in two phases
  // (lib/files/sweep.ts): after the purge, so a picture whose row has just
  // left the bin is written down tonight and removed a night later if
  // nothing names it by then. Logged, not fatal, like the task log; a run
  // that fails or refuses removes nothing.
  let filesRemoved = 0;
  try {
    const swept = await sweepFilesNow();
    if (swept?.refused) {
      console.error(
        `[purge-recycle-bin] file sweep refused, nothing removed: ${swept.refused}.` +
          (swept.wouldRemove.length > 0
            ? ` It would have removed (first ${swept.wouldRemove.length}): ${swept.wouldRemove.join(", ")}. ` +
              "If that list is right, FILES_SWEEP_MAX_REMOVALS=<n>@<date of the night, YYYY-MM-DD> lets that one night's run remove up to n files."
            : ""),
      );
    } else if (swept?.recording && swept.files > 0) {
      console.log(`[purge-recycle-bin] file sweep: recorded its start over ${swept.files} file(s); it removes nothing before its next runs`);
    } else if (swept && (swept.removed > 0 || swept.waiting > 0)) {
      console.log(
        `[purge-recycle-bin] file sweep: removed ${swept.removed} unreferenced file(s); ${swept.waiting} waiting a day, ` +
          `${swept.recent} touched recently, ${swept.noFamily} in folders of no family here left alone`,
      );
    }
    if (swept) filesRemoved = swept.removed;
  } catch (err) {
    console.error("[purge-recycle-bin] file sweep skipped, nothing removed:", err instanceof Error ? err.message : err);
  }
  return NextResponse.json({ purged, purged_task_log: purgedEvents, files_removed: filesRemoved });
}
