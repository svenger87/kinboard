import { NextRequest, NextResponse } from "next/server";
import { google, type calendar_v3 } from "googleapis";
import { resolveGoogleClient } from "@/lib/api-keys";
import { createAdminClient } from "@/lib/db/server";
import type { PersonMappingRule } from "@/lib/calendar-person-matcher";
import { familyMembers, familyPersonIds, syncedEventPersonId } from "@/lib/google-sync-person";
import { getMergedSetting, splitSecrets, upsertSecrets } from "@/lib/integration-secrets";
import {
  orphanedEventIds,
  prunableCalendars,
  type CalendarFetch,
} from "@/lib/google-sync-prune";
import { reconcileGoogleCalendars } from "@/lib/google-calendar-reconcile";
import { eventRowChanged, syncedColumns } from "@/lib/event-sync-write";

const CRON_SECRET = process.env.CRON_SECRET;

interface GoogleCalendarSettings {
  access_token: string;
  refresh_token?: string;
  expiry_date?: number;
  email?: string;
  enabled_calendars?: string[];
  mapping_rules?: PersonMappingRule[];
  last_sync?: string;
  auto_sync?: boolean;
  last_auto_sync?: string;
  auto_sync_error?: string | null;
  needs_reauth?: boolean;
}

// An OAuth refresh that fails with `invalid_grant` means the refresh token is
// dead (consent revoked, password changed, token expired after long disuse).
// That's unrecoverable without the user reconnecting — distinct from a
// transient network blip, which we must NOT flag as needs-reauth.
function isInvalidGrant(e: unknown): boolean {
  const err = e as { response?: { data?: { error?: string } }; message?: string };
  return err?.response?.data?.error === "invalid_grant" || (err?.message?.includes("invalid_grant") ?? false);
}

interface CalendarInfo {
  id: string;
  person_id?: string;
}

interface SyncResult {
  familyId: string;
  success: boolean;
  synced?: number;
  created?: number;
  updated?: number;
  unchanged?: number;
  deleted?: number;
  error?: string;
}

// Sync a single family's Google Calendar
async function syncFamilyCalendar(familyId: string): Promise<SyncResult> {
  const supabase = createAdminClient();

  // Get settings (with real tokens merged in) for this family
  const settings = await getMergedSetting<GoogleCalendarSettings>(familyId, "google_calendar");

  if (!settings) {
    return { familyId, success: false, error: "No Google Calendar settings" };
  }

  if (!settings?.access_token) {
    return { familyId, success: false, error: "No access token" };
  }

  const enabledCalendars = settings.enabled_calendars || [];
  const mappingRules = settings.mapping_rules || [];

  // Before anything else, and before the early return below: a family that
  // unticked its last calendar is exactly the one with events to remove. This
  // is also what cleans up rows left behind before unticking did anything.
  let reconciled;
  try {
    reconciled = await reconcileGoogleCalendars(supabase, familyId, settings.enabled_calendars);
  } catch (reconcileError) {
    console.error(`[google-sync-cron] Error reconciling calendars for family ${familyId}:`, reconcileError);
    return { familyId, success: false, error: "Could not reconcile unticked calendars" };
  }

  if (enabledCalendars.length === 0) {
    return { familyId, success: true, synced: 0, created: 0, updated: 0, deleted: reconciled.deletedEvents };
  }

  // Create OAuth client
  const client = await resolveGoogleClient(familyId);
  const oauth2Client = new google.auth.OAuth2(
    // The family's own OAuth client from Settings, else the server's
    // (lib/api-keys.ts); none at all behaves as before, until a refresh.
    client?.clientId,
    client?.clientSecret,
  );

  oauth2Client.setCredentials({
    access_token: settings.access_token,
    refresh_token: settings.refresh_token,
    expiry_date: settings.expiry_date,
  });

  // Token refresh if needed
  if (settings.expiry_date && Date.now() >= settings.expiry_date - 60000) {
    try {
      const { credentials: newTokens } = await oauth2Client.refreshAccessToken();

      await upsertSecrets(familyId, "google_calendar", {
        access_token: newTokens.access_token,
        ...(newTokens.refresh_token ? { refresh_token: newTokens.refresh_token } : {}),
      });

      const { publicValue: refreshedPublicValue } = splitSecrets("google_calendar", {
        ...settings,
        expiry_date: newTokens.expiry_date,
      });

      await (supabase as any)
        .from("settings")
        .update({
          value: refreshedPublicValue,
          updated_at: new Date().toISOString(),
        })
        .eq("family_id", familyId)
        .eq("key", "google_calendar");

      oauth2Client.setCredentials(newTokens);
    } catch (refreshError) {
      console.error(`[google-sync-cron] Token refresh failed for family ${familyId}:`, refreshError);
      const invalidGrant = isInvalidGrant(refreshError);

      const { publicValue: refreshFailedPublicValue } = splitSecrets("google_calendar", {
        ...settings,
        last_auto_sync: new Date().toISOString(),
        auto_sync_error: "Token refresh failed",
        // Only flag reconnect on a definitively-dead token, not a blip.
        needs_reauth: invalidGrant ? true : (settings.needs_reauth ?? false),
      });

      await (supabase as any)
        .from("settings")
        .update({
          value: refreshFailedPublicValue,
          updated_at: new Date().toISOString(),
        })
        .eq("family_id", familyId)
        .eq("key", "google_calendar");
      return { familyId, success: false, error: "Token refresh failed" };
    }
  }

  try {
    const calendar = google.calendar({ version: "v3", auth: oauth2Client });

    // Get calendars from database
     
    const { data: dbCalendars } = await (supabase as any)
      .from("calendars")
      .select("id, google_calendar_id, person_id")
      .eq("family_id", familyId);

    const familyPeople = await familyPersonIds(supabase, familyId);
    const familyMembersList = await familyMembers(supabase, familyId);
    const calendarPersonMap = new Map<string, CalendarInfo>();
    for (const cal of dbCalendars || []) {
      if (cal.google_calendar_id) {
        calendarPersonMap.set(cal.google_calendar_id, {
          id: cal.id,
          person_id: cal.person_id || undefined,
        });
      }
    }

    // Fetch events for sync window: 1 year past to 1 year future
    const timeMin = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
    const timeMax = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();

    const googleEventIds = new Set<string>();
    /** Per calendar, what the feed contained and whether we read all of it. */
    const fetches: CalendarFetch[] = [];
    let created = 0;
    let updated = 0;
    // Seen and identical: not written, so no notification and no row version.
    let unchanged = 0;
    let deleted = reconciled.deletedEvents;

    for (const googleCalendarId of enabledCalendars) {
      try {
        // Every page, not just the first. `maxResults` caps a page at 2500 and
        // the old call ignored `nextPageToken`, so a calendar bigger than one
        // page was silently truncated. That was survivable while nothing acted
        // on the omissions; now that a missing event means "deleted upstream",
        // a truncated page would read as a mass deletion. Pagination is part of
        // the fix, not a tidy-up.
        const items: calendar_v3.Schema$Event[] = [];
        let pageToken: string | undefined = undefined;
        do {
          // Annotated because `pageToken` is both an input to this call and
          // read back off its result, which TypeScript cannot infer through.
          const res: { data: calendar_v3.Schema$Events } = await calendar.events.list({
            calendarId: googleCalendarId,
            timeMin,
            timeMax,
            singleEvents: true,
            orderBy: "startTime",
            maxResults: 2500,
            showDeleted: true,
            pageToken,
          });
          items.push(...(res.data.items ?? []));
          pageToken = res.data.nextPageToken ?? undefined;
        } while (pageToken);

        const { data: calInfo } = await calendar.calendarList.get({
          calendarId: googleCalendarId,
        });

        let localCalendar = calendarPersonMap.get(googleCalendarId);

        if (!localCalendar) {
           
          const { data: newCal, error: createError } = await (supabase as any)
            .from("calendars")
            .insert({
              family_id: familyId,
              name: calInfo.summary || "Google Calendar",
              google_calendar_id: googleCalendarId,
              color: calInfo.backgroundColor || "#3b82f6",
            })
            .select()
            .single();

          if (createError) {
            console.error(`[google-sync-cron] Error creating calendar for family ${familyId}:`, createError);
            continue;
          }

          localCalendar = { id: newCal.id, person_id: undefined };
          calendarPersonMap.set(googleCalendarId, localCalendar);
        } else {
           
          await (supabase as any)
            .from("calendars")
            .update({
              name: calInfo.summary || "Google Calendar",
              color: calInfo.backgroundColor || "#3b82f6",
              updated_at: new Date().toISOString(),
            })
            .eq("id", localCalendar.id);
        }

        const seenInCalendar = new Set<string>();

        for (const event of items) {
          if (!event.id) continue;

          // Handle cancelled/deleted events
          if (event.status === "cancelled") {
             
            // Scoped to this calendar, and maybeSingle rather than
            // single. Unscoped, a Google calendar subscribed by two
            // families matched the OTHER family's row and deleted it.
            // `.single()` also errors on more than one match, which the
            // caller read as "not found".
            const { data: existingToDelete } = await (supabase as any)
              .from("events")
              .select("id")
              .eq("google_event_id", event.id)
              .eq("calendar_id", localCalendar.id)
              .maybeSingle();

            if (existingToDelete) {
               
              await supabase.from("events").delete().eq("id", existingToDelete.id);
              deleted++;
            }
            continue;
          }

          // Skip events without required fields
          if (!event.summary) continue;

          const isAllDay = !event.start?.dateTime;
          let startAt: string;
          let endAt: string;

          if (isAllDay) {
            // All-day events: Google returns date strings like "2024-01-01"
            // The end date is EXCLUSIVE (a 1-day event on Jan 1 has end "2024-01-02")
            const startDate = event.start?.date;
            const endDate = event.end?.date;

            if (!startDate || !endDate) continue;

            // Subtract 1 day from end since Google uses exclusive end dates
            const endDateObj = new Date(`${endDate}T12:00:00Z`);
            endDateObj.setDate(endDateObj.getDate() - 1);
            const actualEndDate = `${endDateObj.getFullYear()}-${String(endDateObj.getMonth() + 1).padStart(2, '0')}-${String(endDateObj.getDate()).padStart(2, '0')}`;

            // Store as noon UTC - this avoids timezone issues where midnight UTC
            // becomes previous/next day in local timezones
            startAt = `${startDate}T12:00:00Z`;
            endAt = `${actualEndDate}T12:00:00Z`;
          } else {
            // Timed events: use the dateTime directly (includes timezone info)
            const start = event.start?.dateTime;
            const end = event.end?.dateTime;

            if (!start || !end) continue;

            startAt = new Date(start).toISOString();
            endAt = new Date(end).toISOString();
          }

          googleEventIds.add(event.id);
          seenInCalendar.add(event.id);

          // The extended property (stored by Tiedenwerk) first, but only when
          // it names one of this family's people; then the calendar's
          // default person, then the mapping rules, then a name written in
          // the title (lib/google-sync-person.ts).
          const personId = syncedEventPersonId({
            fromGoogle: event.extendedProperties?.private?.person_id,
            familyPeople,
            calendarPersonId: localCalendar.person_id,
            title: event.summary,
            mappingRules,
            people: familyMembersList,
          });

           
          // Same scoping as the delete above. Without the calendar
          // filter, two families subscribed to the same Google calendar
          // updated each other's rows — and because the update also sets
          // calendar_id, the event moved out of one family's calendar
          // into the other's.
          //
          // maybeSingle, not single: `.single()` errors when 0 OR >1 rows
          // match, and both cases returned null data, so a duplicate made
          // the code take the insert branch and add ANOTHER duplicate on
          // every run — every 15 minutes, indefinitely.
          const eventData = {
            calendar_id: localCalendar.id,
            google_event_id: event.id,
            title: event.summary,
            description: event.description || null,
            location: event.location || null,
            start_at: startAt,
            end_at: endAt,
            all_day: isAllDay,
            person_id: personId || null,
            updated_at: new Date().toISOString(),
          };

          const { data: existing } = await (supabase as any)
            .from("events")
            .select(syncedColumns(eventData))
            .eq("google_event_id", event.id)
            .eq("calendar_id", localCalendar.id)
            .order("created_at", { ascending: true })
            .limit(1)
            .maybeSingle();

          if (existing && !eventRowChanged(existing, eventData)) {
            unchanged++;
          } else if (existing) {
             
            await (supabase as any)
              .from("events")
              .update(eventData)
              .eq("id", existing.id);
            updated++;
          } else {
             
            const { error: insertErr } = await (supabase as any)
              .from("events")
              .insert(eventData);
            if (insertErr) {
              // 23505 is the unique index added in
              // migration_events_unique_source_id: another writer created
              // this event between our lookup and our insert. That's the
              // race the index exists to catch, and the row we wanted is
              // already there, so there is nothing to repair.
              if (insertErr.code !== "23505") {
                console.error(
                  `[google-sync-cron] insert failed for ${event.id}:`,
                  insertErr.message,
                );
              }
            } else {
              created++;
            }
          }
        }
        // Reached only if every page was read and every row processed. A
        // calendar that threw falls through to the catch and is never
        // recorded, so it cannot be reconciled below.
        fetches.push({ calendarId: localCalendar.id, seen: seenInCalendar, complete: true });
      } catch (calError) {
        console.error(`[google-sync-cron] Error syncing calendar ${googleCalendarId} for family ${familyId}:`, calError);
      }
    }

    // ---------------------------------------------------------------------
    // Reconcile: an event the feed no longer mentions was deleted on Google.
    //
    // The cancelled-tombstone branch above only catches deletions Google still
    // remembers. A full list mostly just omits what was deleted, so without
    // this pass an event removed upstream stayed on the board for ever —
    // measured on a live instance as 435 local against 434 returned.
    //
    // Bounded to the window that was actually queried. Events outside
    // timeMin..timeMax were never fetched, so their absence says nothing.
    // ---------------------------------------------------------------------
    for (const fetch of prunableCalendars(fetches)) {
      const { data: localEvents } = await (supabase as any)
        .from("events")
        .select("id, google_event_id")
        .eq("calendar_id", fetch.calendarId)
        .not("google_event_id", "is", null)
        .gte("start_at", timeMin)
        .lte("start_at", timeMax);

      const orphans = orphanedEventIds(localEvents ?? [], fetch.seen);
      if (orphans.length === 0) continue;

      // Deleted in chunks: the ids travel in the URL, and a calendar that lost
      // a whole year of events at once would otherwise build a request long
      // enough to be rejected.
      for (let i = 0; i < orphans.length; i += 100) {
        const chunk = orphans.slice(i, i + 100);
        const { error: pruneError } = await (supabase as any)
          .from("events")
          .delete()
          .in("id", chunk);
        if (pruneError) {
          console.error(`[google-sync-cron] Error pruning events for family ${familyId}:`, pruneError);
          break;
        }
        deleted += chunk.length;
      }
    }

    // Update timestamps
    const { publicValue: syncedPublicValue } = splitSecrets("google_calendar", {
      ...settings,
      last_sync: new Date().toISOString(),
      last_auto_sync: new Date().toISOString(),
      auto_sync_error: null,
      needs_reauth: false,
    });

    await (supabase as any)
      .from("settings")
      .update({
        value: syncedPublicValue,
        updated_at: new Date().toISOString(),
      })
      .eq("family_id", familyId)
      .eq("key", "google_calendar");

    return {
      familyId,
      success: true,
      synced: googleEventIds.size,
      created,
      updated,
      unchanged,
      deleted,
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : "Unknown error";
    console.error(`[google-sync-cron] Sync error for family ${familyId}:`, err);

    // Store error in settings
    const { publicValue: errorPublicValue } = splitSecrets("google_calendar", {
      ...settings,
      last_auto_sync: new Date().toISOString(),
      auto_sync_error: errorMessage,
    });

    await (supabase as any)
      .from("settings")
      .update({
        value: errorPublicValue,
        updated_at: new Date().toISOString(),
      })
      .eq("family_id", familyId)
      .eq("key", "google_calendar");

    return { familyId, success: false, error: errorMessage };
  }
}

// POST: Batch sync all families with auto_sync enabled
export async function POST(request: NextRequest) {
  // Validate cron secret
  if (!CRON_SECRET) {
    console.error("[google-sync-cron] CRON_SECRET not configured");
    return NextResponse.json({ error: "Server misconfigured" }, { status: 500 });
  }

  const authHeader = request.headers.get("authorization");
  if (!authHeader || authHeader !== `Bearer ${CRON_SECRET}`) {
    console.warn("[google-sync-cron] Unauthorized access attempt");
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  console.log("[google-sync-cron] Starting batch sync");

  const supabase = createAdminClient();

  // Get all families with auto_sync enabled
   
  const { data: settingsRows, error } = await (supabase as any)
    .from("settings")
    .select("family_id, value")
    .eq("key", "google_calendar");

  if (error) {
    console.error("[google-sync-cron] Error fetching settings:", error);
    return NextResponse.json({ error: "Database error" }, { status: 500 });
  }

  // Filter to only families with auto_sync enabled. Tokens now live in
  // integration_secrets, not this settings value, so the actual
  // access-token presence check happens per-family in syncFamilyCalendar
  // (via getMergedSetting) — families with no stored token still show up
  // here but fail fast there with "No access token".
  const familiesToSync = (settingsRows || []).filter((row: { value: GoogleCalendarSettings }) => {
    const settings = row.value as GoogleCalendarSettings;
    return settings?.auto_sync === true;
  });

  console.log(`[google-sync-cron] Found ${familiesToSync.length} families with auto_sync enabled`);

  if (familiesToSync.length === 0) {
    return NextResponse.json({
      processed: 0,
      succeeded: 0,
      failed: 0,
      message: "No families with auto_sync enabled",
      timestamp: new Date().toISOString(),
    });
  }

  // Process each family independently
  const results = await Promise.allSettled(
    familiesToSync.map((row: { family_id: string }) => syncFamilyCalendar(row.family_id))
  );

  const succeeded = results.filter(
    (r) => r.status === "fulfilled" && r.value.success
  ).length;
  const failed = results.filter(
    (r) => r.status === "rejected" || (r.status === "fulfilled" && !r.value.success)
  ).length;

  // Log individual results
  results.forEach((result, index) => {
    const familyId = familiesToSync[index].family_id;
    if (result.status === "fulfilled") {
      if (result.value.success) {
        console.log(`[google-sync-cron] Family ${familyId}: synced=${result.value.synced}, created=${result.value.created}, updated=${result.value.updated}, unchanged=${result.value.unchanged ?? 0}, deleted=${result.value.deleted}`);
      } else {
        console.error(`[google-sync-cron] Family ${familyId}: failed - ${result.value.error}`);
      }
    } else {
      console.error(`[google-sync-cron] Family ${familyId}: rejected - ${result.reason}`);
    }
  });

  console.log(`[google-sync-cron] Batch sync complete: ${succeeded} succeeded, ${failed} failed`);

  return NextResponse.json({
    processed: familiesToSync.length,
    succeeded,
    failed,
    timestamp: new Date().toISOString(),
  });
}
