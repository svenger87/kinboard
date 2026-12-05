import { NextRequest, NextResponse } from "next/server";
import { apiError, logApiError } from "@/lib/api-error";
import { createAdminClient } from "@/lib/db/server";
import { familyMatchesSession, requireSession } from "@/lib/require-session";
import {
  createCaldavClient,
  createCaldavEvent,
  deleteCaldavEvent,
  updateCaldavEvent,
  CaldavAuthError,
  CaldavConflictError,
} from "@/lib/caldav-client";
import {
  buildCaldavCalendarObject,
  caldavExternalId,
  caldavUidFromExternalId,
  isRecurrenceInstance,
  newCaldavUid,
} from "@/lib/caldav-serialize";
import { getCaldavCredentials } from "@/lib/caldav-credentials";
import { familyTimeZone } from "@/lib/family-time";
import type { ExportEvent } from "@/lib/ics-export";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Write-through to a CalDAV server — the half of discussion #18 that ICS
 * feeds structurally can't do.
 *
 * Mirrors /api/google/events: the client mutates its local row first,
 * then calls here to push. That ordering keeps the UI instant and means a
 * server that's briefly unreachable degrades to "the edit is in Tiedenwerk
 * but not yet on the server" rather than to a lost edit. The difference
 * from the Google route is that failures here are *reported* rather than
 * swallowed — CalDAV servers are self-hosted and often down, so the hooks
 * surface a toast instead of a console.warn nobody reads.
 *
 * CalDAV has no partial update: a PUT replaces the whole resource. So the
 * update path re-reads the event row and serializes it in full rather
 * than trusting the caller to send every field.
 */

// All-day dates are read in the family's zone (familyTimeZone), as the
// outbound feed and the Integration API read them. The server's zone made
// a London family's all-day event two days long on its CalDAV server.

interface CalendarContext {
  familyId: string;
  calendarId: string;
  caldavUrl: string;
  serverUrl: string;
  readOnly: boolean;
}

interface EventRow {
  id: string;
  calendar_id: string;
  google_event_id: string | null;
  title: string;
  description: string | null;
  location: string | null;
  start_at: string;
  end_at: string;
  all_day: boolean;
  starts_on: string | null;
  ends_on: string | null;
  caldav_href: string | null;
  caldav_etag: string | null;
}

function toExportEvent(row: EventRow): ExportEvent {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    location: row.location,
    start_at: row.start_at,
    end_at: row.end_at,
    all_day: row.all_day,
    starts_on: row.starts_on,
    ends_on: row.ends_on,
  };
}

async function readBody(request: NextRequest): Promise<Record<string, unknown> | null> {
  try {
    return (await request.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Load a calendar and confirm it is CalDAV-backed and writable. */
async function loadCalendar(
  familyId: string,
  calendarId: string,
): Promise<CalendarContext | NextResponse> {
  const supabase = createAdminClient();

  const { data } = await supabase
    .from("calendars")
    .select("id, family_id, caldav_url, caldav_server_url, caldav_read_only")
    .eq("id", calendarId)
    .eq("family_id", familyId)
    .maybeSingle();

  if (!data) {
    return NextResponse.json({ error: "Calendar not found" }, { status: 404 });
  }
  if (!data.caldav_url) {
    // Not an error the user caused — the client routes by calendar type,
    // so this means a local-only or Google calendar reached the wrong
    // endpoint. Report it as a no-op rather than a failure.
    return NextResponse.json({ ok: true, skipped: "not-a-caldav-calendar" });
  }
  if (data.caldav_read_only) {
    return NextResponse.json(
      { error: "This calendar is read-only on the server" },
      { status: 403 },
    );
  }

  return {
    familyId,
    calendarId,
    caldavUrl: data.caldav_url,
    serverUrl: data.caldav_server_url ?? data.caldav_url,
    readOnly: false,
  };
}

async function connect(ctx: CalendarContext) {
  const credentials = await getCaldavCredentials(ctx.familyId, ctx.calendarId);
  if (!credentials) {
    throw new CaldavAuthError();
  }
  return createCaldavClient({
    serverUrl: ctx.serverUrl,
    username: credentials.username,
    password: credentials.password,
  });
}

/**
 * Map a thrown CalDAV error onto a status the client can branch on. The
 * server's own answer (or the network library's) goes to the log under the
 * correlation id, not to the client.
 */
async function errorResponse(err: unknown, operation: string): Promise<NextResponse> {
  if (err instanceof CaldavConflictError) {
    return NextResponse.json(
      { error: `CalDAV ${operation} rejected: the event changed on the server since the last sync`, conflict: true },
      { status: 409 },
    );
  }
  if (err instanceof CaldavAuthError) {
    return NextResponse.json({ error: "CalDAV authentication failed — check the username and password" }, { status: 401 });
  }
  await logApiError(`caldav/events ${operation}`, err);
  return apiError(`the CalDAV server did not accept the ${operation}`, "upstream_unavailable");
}

const EVENT_COLUMNS =
  "id, calendar_id, google_event_id, title, description, location, start_at, end_at, all_day, starts_on, ends_on, caldav_href, caldav_etag";

/**
 * PUT a brand-new resource for an event that has no server-side identity
 * yet. Shared by POST and by PATCH's repair path (an event whose original
 * create never reached the server).
 */
async function createOnServer(
  familyId: string,
  eventId: string,
  calendarId: string,
): Promise<NextResponse> {
  const ctx = await loadCalendar(familyId, calendarId);
  if (ctx instanceof NextResponse) return ctx;

  const supabase = createAdminClient();
  const { data: row } = await supabase
    .from("events")
    .select(EVENT_COLUMNS)
    .eq("id", eventId)
    .eq("calendar_id", calendarId)
    .maybeSingle();

  if (!row) {
    return NextResponse.json({ error: "Event not found" }, { status: 404 });
  }

  const uid = newCaldavUid();
  const iCalString = buildCaldavCalendarObject(toExportEvent(row as EventRow), uid, await familyTimeZone(familyId, supabase));

  try {
    const client = await connect(ctx);
    const { href, etag } = await createCaldavEvent(client, ctx.caldavUrl, uid, iCalString);

    await supabase
      .from("events")
      .update({
        google_event_id: caldavExternalId(uid),
        caldav_href: href,
        caldav_etag: etag,
      })
      .eq("id", eventId);

    return NextResponse.json({ ok: true, uid, href, etag });
  } catch (err) {
    return errorResponse(err, "create");
  }
}

// POST: push a newly-created Tiedenwerk event to the server.
export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  const body = await readBody(request);
  if (!body) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });

  const familyId = typeof body.family_id === "string" ? body.family_id : "";
  const eventId = typeof body.event_id === "string" ? body.event_id : "";
  const calendarId = typeof body.calendar_id === "string" ? body.calendar_id : "";

  if (!familyId || !eventId || !calendarId) {
    return NextResponse.json(
      { error: "family_id, event_id and calendar_id are required" },
      { status: 400 },
    );
  }

  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }

  return createOnServer(familyId, eventId, calendarId);
}

// PATCH: replace the resource with the event's current state.
export async function PATCH(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  const body = await readBody(request);
  if (!body) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });

  const familyId = typeof body.family_id === "string" ? body.family_id : "";
  const eventId = typeof body.event_id === "string" ? body.event_id : "";

  if (!familyId || !eventId) {
    return NextResponse.json(
      { error: "family_id and event_id are required" },
      { status: 400 },
    );
  }

  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }

  const supabase = createAdminClient();
  const { data: row } = await supabase
    .from("events")
    .select(EVENT_COLUMNS)
    .eq("id", eventId)
    .maybeSingle();

  if (!row) {
    return NextResponse.json({ error: "Event not found" }, { status: 404 });
  }

  const ctx = await loadCalendar(familyId, row.calendar_id);
  if (ctx instanceof NextResponse) return ctx;

  if (isRecurrenceInstance(row.google_event_id)) {
    return NextResponse.json(
      {
        error:
          "This is one occurrence of a repeating event — edit the series in your calendar app",
        recurring: true,
      },
      { status: 409 },
    );
  }

  const uid = caldavUidFromExternalId(row.google_event_id);
  if (!uid || !row.caldav_href) {
    // The event exists locally but was never written to the server —
    // usually a create whose PUT failed. Creating it now is the right
    // repair, and leaves the caller with a synced event either way.
    return createOnServer(familyId, eventId, row.calendar_id);
  }

  const iCalString = buildCaldavCalendarObject(toExportEvent(row as EventRow), uid, await familyTimeZone(familyId, supabase));

  try {
    const client = await connect(ctx);
    const { etag } = await updateCaldavEvent(
      client,
      row.caldav_href,
      iCalString,
      row.caldav_etag,
    );

    await supabase
      .from("events")
      .update({ caldav_etag: etag })
      .eq("id", eventId);

    return NextResponse.json({ ok: true, etag });
  } catch (err) {
    return errorResponse(err, "update");
  }
}

// DELETE: remove the resource from the server.
export async function DELETE(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  const body = await readBody(request);
  if (!body) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });

  const familyId = typeof body.family_id === "string" ? body.family_id : "";
  const eventId = typeof body.event_id === "string" ? body.event_id : "";

  if (!familyId || !eventId) {
    return NextResponse.json(
      { error: "family_id and event_id are required" },
      { status: 400 },
    );
  }

  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }

  const supabase = createAdminClient();
  const { data: row } = await supabase
    .from("events")
    .select("id, calendar_id, google_event_id, caldav_href, caldav_etag")
    .eq("id", eventId)
    .maybeSingle();

  // Nothing on the server to remove — the local delete stands alone.
  if (!row?.caldav_href) {
    return NextResponse.json({ ok: true, skipped: "no-remote-resource" });
  }

  const ctx = await loadCalendar(familyId, row.calendar_id);
  if (ctx instanceof NextResponse) return ctx;

  if (isRecurrenceInstance(row.google_event_id)) {
    return NextResponse.json(
      {
        error:
          "This is one occurrence of a repeating event — delete the series in your calendar app",
        recurring: true,
      },
      { status: 409 },
    );
  }

  try {
    const client = await connect(ctx);
    await deleteCaldavEvent(client, row.caldav_href, row.caldav_etag);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err, "delete");
  }
}
