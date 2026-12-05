import type { calendar_v3 } from "googleapis";
import type { PersonMappingRule } from "@/lib/calendar-person-matcher";
import { familyMembers, familyPersonIds, syncedEventPersonId } from "@/lib/google-sync-person";
import { orphanedEventIds, prunableCalendars, type CalendarFetch } from "@/lib/google-sync-prune";
import { eventRowChanged, syncedColumns } from "@/lib/event-sync-write";
import { familyTimeZone } from "@/lib/family-time";
import { googleAllDayRow } from "@/lib/google-event-times";

/**
 * Google Calendar → Tiedenwerk, for one family. Shared by:
 *   - /api/cron/google-sync  — every family with auto-sync on
 *   - /api/google/sync       — the "Sync now" button
 *
 * The two routes differ in how they authenticate and in what they write
 * back to the settings row (last_auto_sync / auto_sync_error is the cron's
 * alone), but what a sync does to the events table must not differ. It
 * did: the button's copy read only the first page of each calendar, never
 * removed an event deleted in Google, looked a cancelled event up without
 * its calendar (so a Google calendar two families share could delete the
 * other family's row) and ignored failed inserts. This is the cron's
 * version, moved here unchanged, so both routes run it.
 *
 * Token refresh and the unticked-calendar reconcile stay in the routes;
 * they run before this. Throws on an error outside a single calendar —
 * the routes turn that into their own error answer.
 */

/** The two Google Calendar calls the sync makes; `google.calendar({ version: "v3" })` satisfies it. */
export interface GoogleCalendarReader {
  events: {
    list(params: calendar_v3.Params$Resource$Events$List): Promise<{ data: calendar_v3.Schema$Events }>;
  };
  calendarList: {
    get(params: calendar_v3.Params$Resource$Calendarlist$Get): Promise<{ data: calendar_v3.Schema$CalendarListEntry }>;
  };
}

interface CalendarInfo {
  id: string;
  person_id?: string;
}

export interface GoogleEventsSyncResult {
  /** Distinct Google events written or confirmed this run. */
  synced: number;
  created: number;
  updated: number;
  /** Seen and identical: not written, so no notification and no row version. */
  unchanged: number;
  /** Cancelled tombstones plus events Google no longer lists. */
  deleted: number;
}

export async function syncGoogleCalendarEvents(args: {
  supabase: unknown;
  calendar: GoogleCalendarReader;
  familyId: string;
  enabledCalendars: string[];
  mappingRules: PersonMappingRule[];
  /** Prefix for log lines, so the cron's and the button's runs can be told apart. */
  logTag: string;
  /** Injected by tests; the sync window is measured from it. */
  now?: () => number;
  /** The family's zone; looked up (familyTimeZone) when not given. */
  timeZone?: string;
}): Promise<GoogleEventsSyncResult> {
  const { calendar, familyId, enabledCalendars, mappingRules, logTag } = args;
  const supabase = args.supabase as any;
  const now = args.now ?? Date.now;
  const timeZone = args.timeZone ?? (await familyTimeZone(familyId, supabase));

  // Get calendars from database
  const { data: dbCalendars } = await supabase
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
  const timeMin = new Date(now() - 365 * 24 * 60 * 60 * 1000).toISOString();
  const timeMax = new Date(now() + 365 * 24 * 60 * 60 * 1000).toISOString();

  const googleEventIds = new Set<string>();
  /** Per calendar, what the feed contained and whether we read all of it. */
  const fetches: CalendarFetch[] = [];
  let created = 0;
  let updated = 0;
  let unchanged = 0;
  let deleted = 0;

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
        const { data: newCal, error: createError } = await supabase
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
          console.error(`[${logTag}] Error creating calendar for family ${familyId}:`, createError);
          continue;
        }

        localCalendar = { id: newCal.id, person_id: undefined };
        calendarPersonMap.set(googleCalendarId, localCalendar);
      } else {
        await supabase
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
          const { data: existingToDelete } = await supabase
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
        let startsOn: string | null = null;
        let endsOn: string | null = null;

        if (isAllDay) {
          // All-day events: Google returns date strings like "2024-01-01"
          // The end date is EXCLUSIVE (a 1-day event on Jan 1 has end "2024-01-02")
          const startDate = event.start?.date;
          const endDate = event.end?.date;

          if (!startDate || !endDate) continue;

          // Noon UTC on each day, as ICS stores them, except where that is
          // already the next day in the family's zone (lib/google-event-times.ts).
          ({ startAt, endAt, startsOn, endsOn } = googleAllDayRow(startDate, endDate, timeZone));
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
          starts_on: startsOn,
          ends_on: endsOn,
          person_id: personId || null,
          updated_at: new Date().toISOString(),
        };

        const { data: existing } = await supabase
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
          await supabase
            .from("events")
            .update(eventData)
            .eq("id", existing.id);
          updated++;
        } else {
          const { error: insertErr } = await supabase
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
                `[${logTag}] insert failed for ${event.id}:`,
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
      console.error(`[${logTag}] Error syncing calendar ${googleCalendarId} for family ${familyId}:`, calError);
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
    const { data: localEvents } = await supabase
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
      const { error: pruneError } = await supabase
        .from("events")
        .delete()
        .in("id", chunk);
      if (pruneError) {
        console.error(`[${logTag}] Error pruning events for family ${familyId}:`, pruneError);
        break;
      }
      deleted += chunk.length;
    }
  }

  return { synced: googleEventIds.size, created, updated, unchanged, deleted };
}
