import { createAdminClient } from "@/lib/db/server";
import { fetchIcsCalendar, ICS_WINDOW_FUTURE_DAYS } from "@/lib/ics-fetcher";
import { matchPersonForEvent, PersonMappingRule, type PersonNameCandidate } from "@/lib/calendar-person-matcher";
import { familyMembers } from "@/lib/google-sync-person";
import { familyCalendarSyncFutureDays } from "@/lib/calendar-sync-range-server";
import { eventRowChanged, syncedColumns } from "@/lib/event-sync-write";
import { icsConditionalEtag } from "@/lib/calendar-full-read";
import { jsonObject } from "@/lib/db/json";

/**
 * Per-calendar ICS sync helper. Shared by:
 *   - /api/cron/sync-ics  — fan-out across all ICS-backed calendars
 *     in all families on a 30-min schedule
 *   - /api/calendar/sync-ics  — user-triggered "Sync now" for a single
 *     family, called from the /settings/ics manual-sync button
 *
 * The two endpoints are intentionally separate (cron auth via
 * CRON_SECRET vs family-scoped via family_id body) but share this
 * function so the upsert/delete behaviour can't drift.
 */

export interface IcsSyncResult {
  calendarId: string;
  success: boolean;
  synced?: number;
  created?: number;
  updated?: number;
  deleted?: number;
  notModified?: boolean;
  error?: string;
}

/** When the last full parse was, or null. Only a full parse writes it, never a 304. */
async function lastFullReadAt(
  supabase: any,
  calendarId: string,
): Promise<string | null> {
  const { data } = await supabase
    .from("calendars")
    .select("last_full_sync_at")
    .eq("id", calendarId)
    .maybeSingle();
  return data?.last_full_sync_at ?? null;
}

export async function syncIcsCalendar(
  calendarId: string,
  icsUrl: string,
  previousEtag: string | null,
  calendarPersonId: string | null,
  mappingRules: PersonMappingRule[],
  futureDays: number = ICS_WINDOW_FUTURE_DAYS,
  people: PersonNameCandidate[] = [],
): Promise<IcsSyncResult> {
  const supabase = createAdminClient();

  // Honour the stored ETag only if we've re-parsed this feed recently.
  //
  // The sync window is relative to now (see icsSyncWindow), but a
  // conditional GET is keyed on content. A feed that never changes —
  // school holidays, a club fixture list, a shared calendar set up once —
  // answers 304 forever, so the window advances past events we never
  // parsed and the far end of the calendar goes quietly empty. A full
  // re-read every so often fills it in, and still leaves the ETag doing
  // its job the rest of the time. The age is the last *full* read's
  // (lib/calendar-full-read.ts): measured from last_synced_at, which the
  // 304 branch below bumps, it never got old enough to matter.
  const effectiveEtag = icsConditionalEtag(
    previousEtag,
    await lastFullReadAt(supabase, calendarId),
    Date.now(),
  );

  let fetchResult;
  try {
    fetchResult = await fetchIcsCalendar(icsUrl, effectiveEtag, futureDays);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown fetch error";
    console.error(`[ics-sync] Fetch failed for calendar ${calendarId}: ${msg}`);
    return { calendarId, success: false, error: msg };
  }

  const now = new Date().toISOString();

  if (fetchResult.notModified) {
    // Server returned 304 — no parse needed, just bump last_synced_at.
    // Not last_full_sync_at: nothing was parsed, so the window did not move.

    await supabase
      .from("calendars")
      .update({ last_synced_at: now })
      .eq("id", calendarId);
    console.log(`[ics-sync] Calendar ${calendarId}: 304 Not Modified`);
    return { calendarId, success: true, notModified: true, synced: 0, created: 0, updated: 0, deleted: 0 };
  }

  const { events } = fetchResult;
  const freshUids = new Set(events.map((e) => `ics:${e.uid}`));

  let created = 0;
  let updated = 0;
  let deleted = 0;

  for (const ev of events) {
    const googleEventId = `ics:${ev.uid}`;

    let personId: string | null = calendarPersonId;
    if (!personId) {
      personId = matchPersonForEvent(ev.title, mappingRules, people) ?? null;
    }

    const eventData = {
      calendar_id: calendarId,
      google_event_id: googleEventId,
      title: ev.title,
      description: ev.description,
      location: ev.location,
      start_at: ev.start_at,
      end_at: ev.end_at,
      all_day: ev.all_day,
      // The feed's own dates (#733); the database sets the timestamps from them.
      starts_on: ev.starts_on ?? null,
      ends_on: ev.ends_on ?? null,
      person_id: personId,
      updated_at: now,
    };


    const { data: found } = await supabase
      .from("events")
      .select(syncedColumns(eventData))
      .eq("calendar_id", calendarId)
      .eq("google_event_id", googleEventId)
      // maybeSingle, not single: `.single()` errors when more than one
      // row matches as well as when none does, and both surfaced as null
      // — so an existing duplicate sent this down the insert path and
      // added another one on every sync.
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    // syncedColumns() picks the columns at run time, which a typed select
    // cannot parse: the row holds those columns, id among them.
    const existing = found as unknown as ({ id: string } & Record<string, unknown>) | null;

    if (existing && !eventRowChanged(existing, eventData)) {
      // Identical: nothing written, nothing for open screens to refetch.
    } else if (existing) {

      await supabase
        .from("events")
        .update(eventData)
        .eq("id", existing.id);
      updated++;
    } else {

      await supabase.from("events").insert(eventData);
      created++;
    }
  }

  // Delete events present in the previous fetch but not the current one

  const { data: existingIcsEvents } = await supabase
    .from("events")
    .select("id, google_event_id")
    .eq("calendar_id", calendarId)
    .like("google_event_id", "ics:%");

  for (const row of existingIcsEvents ?? []) {
    // The prefix filter only returns rows that have an external id.
    if (!freshUids.has(row.google_event_id!)) {

      await supabase.from("events").delete().eq("id", row.id);
      deleted++;
    }
  }

  // Persist updated ETag + last_synced_at, and that this was a full read

  await supabase
    .from("calendars")
    .update({
      ics_etag: fetchResult.etag,
      last_synced_at: now,
      last_full_sync_at: now,
    })
    .eq("id", calendarId);

  console.log(
    `[ics-sync] Calendar ${calendarId}: synced=${events.length}, created=${created}, updated=${updated}, deleted=${deleted}`,
  );

  return {
    calendarId,
    success: true,
    synced: events.length,
    created,
    updated,
    deleted,
  };
}

/**
 * Sync every ICS-backed calendar for a single family. The shape mirrors
 * the cron's per-family iteration but bounded to one family — used by
 * the user-triggered "Sync now" button on /settings/ics.
 */
export async function syncFamilyIcsCalendars(familyId: string) {
  const supabase = createAdminClient();


  const { data: icsCalendars, error } = await supabase
    .from("calendars")
    .select("id, family_id, ics_url, ics_etag, person_id")
    .eq("family_id", familyId)
    .not("ics_url", "is", null);

  if (error) {
    throw new Error(`Database error: ${error.message ?? "unknown"}`);
  }

  if (!icsCalendars || icsCalendars.length === 0) {
    return {
      processed: 0,
      succeeded: 0,
      failed: 0,
      results: [] as IcsSyncResult[],
    };
  }

  // Reuse the per-family mapping rules saved on the google_calendar
  // settings key (same conventions as the cron path).

  const { data: settingsRow } = await supabase
    .from("settings")
    .select("value")
    .eq("family_id", familyId)
    .eq("key", "google_calendar")
    .single();

  // The Google settings page writes mapping_rules as PersonMappingRule[];
  // read back unvalidated, as before.
  const mappingRules = (jsonObject(settingsRow?.value)?.mapping_rules ?? []) as unknown as PersonMappingRule[];
  const people = await familyMembers(supabase, familyId);
  const futureDays = await familyCalendarSyncFutureDays(familyId, supabase);

  const results = await Promise.allSettled(
    icsCalendars.map(
      (cal: {
        id: string;
        ics_url: string;
        ics_etag: string | null;
        person_id: string | null;
      }) =>
        syncIcsCalendar(cal.id, cal.ics_url, cal.ics_etag, cal.person_id, mappingRules, futureDays, people),
    ),
  );

  const succeeded = results.filter(
    (r): r is PromiseFulfilledResult<IcsSyncResult> => r.status === "fulfilled" && r.value.success,
  ).length;
  const failed = results.length - succeeded;

  return {
    processed: icsCalendars.length,
    succeeded,
    failed,
    results: results.map((r) =>
      r.status === "fulfilled"
        ? r.value
        : ({ calendarId: "unknown", success: false, error: String(r.reason) } as IcsSyncResult),
    ),
  };
}
