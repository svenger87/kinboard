import type { EventWithCalendar } from "@/hooks/use-supabase-queries";
import { eventLocalRange } from "@/lib/all-day";

/**
 * An event as the calendar draws it: the Calendar page and the Calendar
 * widget on a designed Home (RFC-022) read the same rows the same way, so a
 * colour or a person fallback cannot differ between the two.
 */
export interface CalendarEvent {
  id: string;
  title: string;
  start: Date;
  end: Date;
  allDay: boolean;
  color: string;
  location?: string;
  description?: string;
  person_id?: string;
  calendar_name?: string;
  is_holiday?: boolean;
  is_waste_collection?: boolean;
  calendar_id?: string;
  /** Set on an occurrence of a repeating event, with the repeat as RRULE text. */
  series_id?: string;
  recurrence_rule?: string;
}

/** A task for nobody in particular, or for a person since removed. */
export const TASK_UNASSIGNED_COLOR = "hsl(var(--muted-foreground))";

/**
 * A raw events-table row (with its calendar) in the display shape: the
 * event's person first, then the calendar's, and that person's colour, then
 * the calendar's, then blue.
 */
export function toCalendarEvent(
  event: EventWithCalendar,
  people: readonly { id: string; color: string }[] | null | undefined,
  zone: string | undefined,
): CalendarEvent {
  const personId = event.person_id || event.calendar?.person_id;
  const person = personId ? people?.find((p) => p.id === personId) : undefined;
  // An all-day event is drawn on its own dates (#733): the viewer's midnight
  // of the first day to the end of the last, so every local-day rule below
  // lands on those dates on any screen in any zone. A timed one at the
  // family's wall time (`zone`, useFamilyDisplayZone), so the views' local
  // days and hours are the family's (#700).
  const range = eventLocalRange(event, zone);
  return {
    id: event.id,
    title: event.title,
    start: range.start,
    end: range.end,
    allDay: event.all_day ?? false,
    color: person?.color || event.calendar?.color || "#3b82f6",
    location: event.location || undefined,
    description: event.description || undefined,
    person_id: personId ?? undefined,
    calendar_name: event.calendar?.name,
    is_holiday: event.calendar?.is_holidays ?? false,
    is_waste_collection: event.calendar?.is_waste_collection ?? false,
    calendar_id: event.calendar_id,
    series_id: event.series_id ?? undefined,
    recurrence_rule: event.recurrence_rule ?? undefined,
  };
}

/**
 * The last instant an event covers: one millisecond before its end, or its
 * start for a zero-length event.
 *
 * An end is exclusive. A film from 20:00 to 00:00 ends as the next day
 * begins and is not on that day at all, but reading `end` as a day put it
 * on both — in the week's all-day row across two days, in two month cells,
 * and in the next day's list. One millisecond earlier is the right day for
 * every all-day form too: the inclusive ends every writer stores today
 * (12:00 UTC or local 23:59:59.999 of the last day) and the exclusive
 * local midnight of old imported rows. lib/school-day-rule.ts's
 * lastDayCovered applies the same rule on the server.
 */
export function lastCoveredInstant(event: { start: Date; end: Date }): Date {
  const start = event.start.getTime();
  const end = event.end.getTime();
  return end > start ? new Date(end - 1) : event.start;
}

const localDayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

/** Whether any part of the event falls on `day` (local days). */
export function eventCoversDay(event: { start: Date; end: Date }, day: Date): boolean {
  const first = localDayStart(event.start).getTime();
  const last = localDayStart(lastCoveredInstant(event)).getTime();
  const d = localDayStart(day).getTime();
  return d >= first && d <= last;
}

/** Whether the event covers more than one local day. */
export function spansSeveralDays(event: { start: Date; end: Date }): boolean {
  return localDayStart(lastCoveredInstant(event)).getTime() > localDayStart(event.start).getTime();
}
