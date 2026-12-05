/**
 * What Home reads, worked out without React (RFC-022 step 2): the one window
 * of events Home asks the server for, how a widget that shows fewer days cuts
 * its own days from it, and which shared queries a set of Home widgets needs.
 * `hooks/use-home-data.ts` runs the queries; this file decides them.
 */
import { addDays, endOfDay } from "date-fns";
import { eventLocalRange } from "@/lib/all-day";
import { fromFamilyWall } from "@/lib/family-wall-time";

/**
 * Days after today that Home's events cover: the Events widget's fortnight,
 * which is the longest look ahead of any Home widget. Every shorter view --
 * the bins, the week overview, and later today's strip and the family
 * members' week -- is a slice of it, not a request of its own.
 */
export const HOME_EVENT_DAYS = 14;

export interface HomeEventWindow {
  /** Start of the family's day, as an ISO instant. */
  startDate: string;
  /** End of the family's day HOME_EVENT_DAYS later, as an ISO instant. */
  endDate: string;
}

/**
 * The events window for the family's day, `today` being any moment of it as
 * the family's wall time (a `useToday()` value is its start), `zone` the
 * family's zone or undefined for this device's (lib/family-wall-time.ts). The
 * strings are the query key: every Home widget that asks for this window
 * shares one request and one refetch per change, so the strings must come
 * out identical for the whole day.
 */
export function homeEventWindow(today: number | Date, zone: string | undefined): HomeEventWindow {
  const start = new Date(today);
  start.setHours(0, 0, 0, 0);
  return {
    startDate: fromFamilyWall(start, zone).toISOString(),
    endDate: fromFamilyWall(endOfDay(addDays(start, HOME_EVENT_DAYS)), zone).toISOString(),
  };
}

interface Timed {
  start_at: string;
  end_at?: string | null;
  all_day?: boolean | null;
  starts_on?: string | null;
  ends_on?: string | null;
}

/**
 * The events that overlap `[from, to]`, by the rule the events query applies
 * on the server (starts no later than `to`, ends no earlier than `from`), so a
 * widget cutting a shorter window from Home's fortnight gets exactly the rows
 * its own request would have returned. Order is kept. `from` and `to` are the
 * family's wall time, `zone` its zone (lib/family-wall-time.ts).
 */
export function eventsOverlapping<T extends Timed>(
  events: readonly T[] | null | undefined,
  from: Date,
  to: Date,
  zone: string | undefined,
): T[] {
  if (!events) return [];
  const lo = from.getTime();
  const hi = to.getTime();
  return events.filter((event) => {
    // An all-day event over its own dates (#733), a timed one at the
    // family's wall time (#700).
    const range = eventLocalRange(event, zone);
    return range.start.getTime() <= hi && range.end.getTime() >= lo;
  });
}

/** The queries Home's widgets share: each is one request however many widgets read it. */
export interface HomeDataNeeds {
  events: boolean;
  todos: boolean;
  people: boolean;
  birthdays: boolean;
}

export const NO_HOME_DATA: HomeDataNeeds = { events: false, todos: false, people: false, birthdays: false };

/**
 * Which shared queries each Home widget reads. Widgets not listed read none
 * of them: what they show (weather, shopping, notes, meal plan, timers…) is
 * theirs alone and fetched once whoever renders it. The clock block's parts
 * are here too, under the names RFC-022 §3.2 gives them, because a designed
 * Home places them like any other widget.
 */
const WIDGET_NEEDS: Record<string, Partial<HomeDataNeeds>> = {
  upcomingEvents: { events: true, todos: true, people: true },
  wasteCollection: { events: true },
  weekOverview: { events: true, todos: true, birthdays: true },
  calendar: { events: true, todos: true, people: true },
  birthday: { birthdays: true, people: true },
  tasks: { todos: true, people: true },
  schedule: { people: true },
  pocketMoney: { people: true },
  creatures: { people: true },
  todayStrip: { events: true, people: true },
  familyMembers: { events: true, todos: true, people: true },
};

/**
 * What a Home showing these widgets has to load. A query no widget on screen
 * reads stays off, so a family that hides the birthdays and the week overview
 * does not fetch birthdays for Home -- the same requests as today, no more.
 */
export function homeDataNeeds(widgets: Iterable<string>): HomeDataNeeds {
  const needs = { ...NO_HOME_DATA };
  for (const widget of widgets) {
    const own = WIDGET_NEEDS[widget];
    if (!own) continue;
    for (const key of Object.keys(own) as (keyof HomeDataNeeds)[]) {
      if (own[key]) needs[key] = true;
    }
  }
  return needs;
}
