import type { EventWithCalendar } from "@/hooks/use-supabase-queries";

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
): CalendarEvent {
  const personId = event.person_id || event.calendar?.person_id;
  const person = personId ? people?.find((p) => p.id === personId) : undefined;
  return {
    id: event.id,
    title: event.title,
    start: new Date(event.start_at),
    end: new Date(event.end_at),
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
