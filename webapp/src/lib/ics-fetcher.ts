import * as ical from "node-ical";
import { appUserAgent } from "@/lib/user-agent";

export interface IcsEvent {
  uid: string;
  title: string;
  description: string | null;
  location: string | null;
  start_at: string;
  end_at: string;
  all_day: boolean;
  /** All-day events: the first and last day (inclusive) as written in the feed (#733). */
  starts_on?: string;
  ends_on?: string;
}

export interface IcsFetchResult {
  events: IcsEvent[];
  etag: string | null;
  notModified: boolean;
}

const ICS_FETCH_TIMEOUT_MS = 30_000;
const MAX_ICS_BYTES = 5 * 1024 * 1024; // 5 MB

/**
 * The sync window every iCalendar-shaped source is scoped to: 30 days of
 * history, fixed, through a configurable number of days ahead. Shared with
 * the CalDAV path (see lib/caldav-client.ts) so a family's events table has
 * one retention story regardless of which provider a calendar came from.
 *
 * The future side is a per-family setting (discussion #349 —
 * `calendar_sync_range` / SETTINGS_KEYS.calendarSyncRange, see
 * lib/calendar-sync-range.ts) so a feed that is a school year or a season of
 * fixtures doesn't get truncated at two months. `ICS_WINDOW_FUTURE_DAYS` is
 * only the default used when a family hasn't picked, or picked something
 * invalid.
 */
export const ICS_WINDOW_PAST_DAYS = 30;
export const ICS_WINDOW_FUTURE_DAYS = 60;

export interface IcsWindow {
  start: Date;
  end: Date;
}

export function icsSyncWindow(
  now: Date = new Date(),
  futureDays: number = ICS_WINDOW_FUTURE_DAYS,
): IcsWindow {
  const start = new Date(now);
  start.setDate(start.getDate() - ICS_WINDOW_PAST_DAYS);
  const end = new Date(now);
  end.setDate(end.getDate() + futureDays);
  return { start, end };
}

/**
 * Fetch + parse an ICS URL. Handles webcal:// → https:// rewrite (iCloud
 * shares calendars as webcal links), respects ETag for conditional GETs,
 * caps response size at 5 MB to avoid memory blowups on misconfigured sources.
 *
 * Returns parsed events scoped to a window (-30 days through `futureDays`
 * ahead of now, default 60) to keep the events table from growing
 * unboundedly for calendars that include long histories. Recurring events
 * that land in the window are expanded; events outside are skipped.
 */
export async function fetchIcsCalendar(
  rawUrl: string,
  previousEtag?: string | null,
  futureDays: number = ICS_WINDOW_FUTURE_DAYS,
): Promise<IcsFetchResult> {
  // webcal:// is iCloud's "subscribe via Calendar.app" scheme. For HTTPS
  // fetches we rewrite to https:// — same content, fetchable URL.
  let url = rawUrl.trim();
  if (url.startsWith("webcal://")) url = "https://" + url.slice(9);
  if (url.startsWith("webcals://")) url = "https://" + url.slice(10);

  if (!url.startsWith("https://") && !url.startsWith("http://")) {
    throw new Error("ICS URL must be http(s) or webcal");
  }

  const headers: Record<string, string> = {
    "User-Agent": appUserAgent("ICS sync"),
    Accept: "text/calendar, application/calendar+xml, */*",
  };
  if (previousEtag) headers["If-None-Match"] = previousEtag;

  const response = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(ICS_FETCH_TIMEOUT_MS),
    redirect: "follow",
  });

  if (response.status === 304) {
    return { events: [], etag: previousEtag ?? null, notModified: true };
  }
  if (!response.ok) {
    throw new Error(`ICS fetch failed: HTTP ${response.status}`);
  }

  // Cap response size before reading
  const contentLength = response.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_ICS_BYTES) {
    throw new Error(
      `ICS response too large: ${contentLength} bytes (max ${MAX_ICS_BYTES})`
    );
  }

  const text = await response.text();
  if (text.length > MAX_ICS_BYTES) {
    throw new Error(
      `ICS response too large after read: ${text.length} bytes`
    );
  }

  assertLooksLikeCalendar(text, response);

  const events = parseIcsEvents(text, icsSyncWindow(new Date(), futureDays));
  const newEtag = response.headers.get("etag");

  return { events, etag: newEtag, notModified: false };
}

/**
 * Refuse a 200 that isn't an iCalendar document.
 *
 * `ical.sync.parseICS` doesn't throw on rubbish — hand it an HTML login
 * page, a Cloudflare interstitial or a "share link expired" page that
 * answers 200, and it returns an object with no VEVENT components. The
 * sync then reads that as "this calendar now has zero events" and
 * deletes every event it had, which is how a family calendar empties
 * itself because a provider had a bad afternoon.
 *
 * A genuinely empty calendar is a different thing and must still work:
 * it says BEGIN:VCALENDAR and simply contains no VEVENT. So the test is
 * for the envelope, not for the contents.
 *
 * Throwing here rather than returning empty puts this on the same path
 * as a transport failure, which the caller already handles by leaving
 * the existing events alone.
 */
function assertLooksLikeCalendar(text: string, response: Response): void {
  // Only the head is checked: the marker is the first line of any valid
  // iCalendar stream, and scanning a multi-megabyte body for it would
  // let a large HTML page pass on a stray mention.
  if (/BEGIN:VCALENDAR/i.test(text.slice(0, 2048))) return;

  const contentType = response.headers.get("content-type") ?? "unknown";
  const preview = text.slice(0, 80).replace(/\s+/g, " ").trim();
  throw new Error(
    `Response was not an iCalendar document (content-type: ${contentType}). ` +
      `Existing events were left untouched. First bytes: ${preview}`,
  );
}

/**
 * Parse raw iCalendar text into window-scoped events. Split out of
 * `fetchIcsCalendar` so the CalDAV path can reuse the exact same parsing
 * and recurrence expansion on the bodies a `calendar-query` REPORT
 * returns — the transport differs, the VEVENT semantics don't.
 */
export function parseIcsEvents(
  text: string,
  window: IcsWindow = icsSyncWindow(),
): IcsEvent[] {
  return expandToWindow(ical.sync.parseICS(text), window);
}

function expandToWindow(
  parsed: ical.CalendarResponse,
  { start: windowStart, end: windowEnd }: IcsWindow,
): IcsEvent[] {
  const out: IcsEvent[] = [];

  for (const key of Object.keys(parsed)) {
    const component = parsed[key];
    if (!component || component.type !== "VEVENT") continue;

    const ev = component as ical.VEvent;

    if (ev.rrule) {
      // Use the library's expandRecurringEvent for proper RRULE + EXDATE + RECURRENCE-ID handling.
      // expandOngoing keeps an occurrence that began before the window and is
      // still running in it — the sync deletes whatever this leaves out.
      let instances: ical.EventInstance[];
      try {
        instances = ical.expandRecurringEvent(ev, {
          from: windowStart,
          to: windowEnd,
          includeOverrides: true,
          excludeExdates: true,
          expandOngoing: true,
        });
      } catch (err) {
        // One rule the library cannot expand must not cost the family the
        // rest of the calendar: skip that event, keep the others.
        console.warn(
          `[ics] skipped a repeating event whose rule could not be expanded: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        continue;
      }

      // Bound the work per event. The bound grows with the window, so a
      // daily or twice-daily series still reaches the far edge of a 365-day
      // range; a fixed 200 used to cut a Monday-to-Friday series off in
      // August.
      const capped = instances.slice(0, occurrenceCap(windowStart, windowEnd));
      for (const instance of capped) {
        const mapped = mapInstance(instance);
        if (mapped) out.push(mapped);
      }
    } else {
      // Non-recurring event: keep it when it overlaps the window. Testing
      // the start alone dropped an event that began more than 30 days ago
      // and was still running — six weeks of holidays vanished on day 31.
      const start = ev.start;
      if (!start) continue;
      const startDate = start instanceof Date ? start : new Date(String(start));

      const end = ev.end;
      const endDate = end instanceof Date ? end : (end ? new Date(String(end)) : startDate);
      if (endDate < windowStart || startDate > windowEnd) continue;

      const isAllDay = ev.datetype === "date";
      const anchoredStart = isAllDay ? allDayAnchor(startDate) : startDate;
      const anchoredEnd = isAllDay ? allDayEndAnchor(endDate, anchoredStart) : endDate;

      out.push({
        uid: ev.uid,
        title: extractString(ev.summary) ?? "(untitled)",
        description: extractString(ev.description) ?? null,
        location: extractString(ev.location) ?? null,
        start_at: anchoredStart.toISOString(),
        end_at: anchoredEnd.toISOString(),
        all_day: isAllDay,
        ...(isAllDay ? allDayDates(anchoredStart, anchoredEnd) : {}),
      });
    }
  }

  return out;
}

/** At most two occurrences per day of the window, and never fewer than 200. */
function occurrenceCap(windowStart: Date, windowEnd: Date): number {
  const days = Math.ceil((windowEnd.getTime() - windowStart.getTime()) / 86_400_000);
  return Math.max(200, days * 2);
}

/**
 * Anchor an all-day event to 12:00 UTC on its own calendar date.
 *
 * A DATE-valued DTSTART ("20260807") has no timezone — it is a calendar day.
 * node-ical resolves it against the *server's* zone, so on a Europe/Berlin box
 * "20260807" arrives as 2026-08-06T22:00:00Z. Every renderer then formats that
 * instant in the *viewer's* zone, so anyone west of the server sees the day
 * before: an event on the 7th shows as the 6th, and with the exclusive DTEND it
 * renders as a two-day 6–7 band (issue #145). It cancels out only when viewer
 * and server share a zone, which is why it survived this long.
 *
 * node-ical builds the Date from local midnight, so its local Y/M/D components
 * are the date as written in the file. Rebuilding at 12:00 UTC puts the instant
 * far enough from both midnights that local-time rendering lands on the right
 * day for every offset from UTC-12 to UTC+11:59 — the same trick birthday.ts
 * uses with "T12:00:00".
 *
 * The remaining gap is UTC+12 and beyond (Kiribati, Samoa, Chatham). No single
 * instant can represent one calendar date everywhere: the world spans 26 hours,
 * so any anchor is wrong for someone. Closing that needs date-only columns
 * rather than timestamptz, which is a schema change, not this.
 */
function allDayAnchor(local: Date): Date {
  return new Date(Date.UTC(local.getFullYear(), local.getMonth(), local.getDate(), 12, 0, 0, 0));
}

/**
 * DTEND on a DATE-valued event is *exclusive* — a single day on the 7th is
 * written DTSTART:20260807 / DTEND:20260808. Stored verbatim that becomes a
 * two-day event. Step back a day so end_at is the inclusive last day, which is
 * what the calendar views assume when they test a day against start..end.
 */
function allDayEndAnchor(localExclusiveEnd: Date, startAnchor: Date): Date {
  const end = new Date(Date.UTC(
    localExclusiveEnd.getFullYear(),
    localExclusiveEnd.getMonth(),
    localExclusiveEnd.getDate() - 1,
    12, 0, 0, 0,
  ));
  // A malformed feed can put DTEND on or before DTSTART; never invert the event.
  return end < startAnchor ? startAnchor : end;
}

/**
 * The feed's own dates of an all-day event, from the two anchors: 12:00 UTC
 * of DTSTART's date and of the inclusive last day, so their UTC dates are the
 * dates as written. These are what is stored (events.starts_on / ends_on);
 * the anchors stay as start_at / end_at only until the database replaces
 * them with the family's midnight (migrations/121). No zone is involved,
 * which is why a family at UTC+13 gets the feed's day too.
 */
function allDayDates(startAnchor: Date, endAnchor: Date): { starts_on: string; ends_on: string } {
  return { starts_on: startAnchor.toISOString().slice(0, 10), ends_on: endAnchor.toISOString().slice(0, 10) };
}

function mapInstance(instance: ical.EventInstance): IcsEvent | null {
  const start = instance.start instanceof Date
    ? instance.start
    : new Date(String(instance.start));
  const end = instance.end instanceof Date
    ? instance.end
    : (instance.end ? new Date(String(instance.end)) : start);

  const ev = instance.event;

  // Recurring all-day instances need the same anchoring as single events —
  // rrule expands them at the server's local midnight too.
  const anchoredStart = instance.isFullDay ? allDayAnchor(start) : start;
  const anchoredEnd = instance.isFullDay ? allDayEndAnchor(end, anchoredStart) : end;

  return {
    // The uid keys on the instance's own start, so it must stay stable across
    // the anchoring change or every recurrence looks new and re-inserts.
    uid: `${ev.uid}__${anchoredStart.toISOString()}`,
    title: extractString(instance.summary) ?? extractString(ev.summary) ?? "(untitled)",
    description: extractString(ev.description) ?? null,
    location: extractString(ev.location) ?? null,
    start_at: anchoredStart.toISOString(),
    end_at: anchoredEnd.toISOString(),
    all_day: instance.isFullDay,
    ...(instance.isFullDay ? allDayDates(anchoredStart, anchoredEnd) : {}),
  };
}

/** node-ical ParameterValue can be a plain string or an object with val property */
function extractString(
  value: ical.ParameterValue | string | undefined | null
): string | null {
  if (!value) return null;
  if (typeof value === "string") {
    const t = value.trim();
    return t.length > 0 ? t : null;
  }
  // ParameterValue object shape: { val: string, params?: Record<string,string> }
  const v = (value as { val?: string }).val;
  if (typeof v === "string") {
    const t = v.trim();
    return t.length > 0 ? t : null;
  }
  return null;
}
