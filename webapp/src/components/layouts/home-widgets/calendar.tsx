"use client";

import { useCallback, useMemo } from "react";
import { useRouter } from "next/navigation";
import { addDays, endOfDay, format } from "date-fns";
import { Calendar as CalendarIcon } from "lucide-react";
import { useTranslations, useLocale } from "next-intl";
import { WeekView } from "@/components/calendar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useHomeDataContext } from "@/components/layouts/home-data-context";
import { useSetting } from "@/hooks";
import { useHolidayEntries } from "@/hooks/use-holiday-entries";
import { useHolidayRegion } from "@/hooks/use-holiday-region";
import { useTodoHistory } from "@/hooks/use-todo-history";
import { useMinuteClock } from "@/hooks/use-creature-mood";
import { eventsOverlapping } from "@/lib/home-data";
import { TASK_UNASSIGNED_COLOR, toCalendarEvent, type CalendarEvent } from "@/lib/calendar-event";
import {
  DEFAULT_CALENDAR_DISPLAY,
  holidaysByDay,
  isTaskEventId,
  taskDotsByDay,
  taskOccurrencesIn,
  type CalendarDisplaySettings,
} from "@/lib/calendar-markers";
import { schoolBreaks } from "@/lib/calendar-school-breaks";
import { toLocalDateKey } from "@/lib/local-date";
import { familyNow } from "@/lib/family-wall-time";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import type { HomeWidgetProps } from "./shared";
import { HomeCard } from "./frame";

/**
 * The Calendar page's week in a box of a designed Home (#612, RFC-022 §3.1,
 * fixed): the page's own WeekView, drawn to fit (`fit`), seven days from
 * today, so a wall screen never spends a column on a day that is over and
 * the events come from Home's shared fortnight instead of a request of
 * their own. The day markers follow Settings → Calendar as on the page.
 *
 * As the other Home widgets, it opens rather than edits: an event opens in
 * the calendar (`/calendar?event=`, its detail dialog), a day opens that day
 * there, a task opens Tasks, and the title row opens the calendar. It does
 * not page through weeks: Home shows now, the calendar has the rest.
 */
export function CalendarHomeWidget({ editing }: HomeWidgetProps) {
  const t = useTranslations("calendar");
  const locale = useLocale();
  const router = useRouter();
  const home = useHomeDataContext();
  // Re-drawn every minute, so the line at the current time moves on a screen left on all day.
  useMinuteClock();

  const first = useMemo(() => new Date(home.today), [home.today]);
  const last = useMemo(() => endOfDay(addDays(first, 6)), [first]);
  const fromKey = toLocalDateKey(first);
  const toKey = toLocalDateKey(last);

  // The family's wall time throughout (#700): `first` is the family's today.
  const events: CalendarEvent[] = useMemo(
    () => eventsOverlapping(home.events, first, last, home.zone).map((row) => toCalendarEvent(row, home.people, home.zone)),
    [home.events, home.people, home.zone, first, last],
  );

  // The page's markers, behind the same family-wide switches.
  const { data: display } = useSetting<CalendarDisplaySettings>(SETTINGS_KEYS.calendarDisplay, DEFAULT_CALENDAR_DISPLAY);
  const showHolidays = display?.showHolidays ?? false;
  const showTasks = display?.showTasks ?? false;
  const { region } = useHolidayRegion();
  const holidayMarkers = useMemo(
    () => (showHolidays && region ? holidaysByDay(region, first, last, locale) : undefined),
    [showHolidays, region, first, last, locale],
  );
  const { entries } = useHolidayEntries(fromKey, toKey, home.events);
  const breaks = useMemo(() => schoolBreaks(entries), [entries]);
  const { data: history } = useTodoHistory(fromKey, toKey, {
    enabled: showTasks && (home.todos ?? []).some((task) => task.track_completion),
  });
  const taskMarkers = useMemo(() => {
    if (!showTasks) return undefined;
    const occurrences = taskOccurrencesIn(home.todos ?? [], home.people ?? [], [[first, last]], TASK_UNASSIGNED_COLOR, familyNow(home.zone), history);
    return taskDotsByDay(
      occurrences.map((o) => ({ dayKey: toLocalDateKey(o.date), personId: o.personId ?? null, status: o.status })),
      home.people ?? [],
      TASK_UNASSIGNED_COLOR,
    );
  }, [showTasks, home.todos, home.people, home.zone, first, last, history]);

  const openDay = useCallback((day: Date) => router.push(`/calendar?date=${format(day, "yyyy-MM-dd")}`), [router]);
  const openEvent = useCallback(
    (event: { id: string }) => router.push(isTaskEventId(event.id) ? "/todos" : `/calendar?event=${encodeURIComponent(event.id)}`),
    [router],
  );

  const loading = home.eventsLoading;
  return (
    <HomeCard
      testId="home-widget-calendar"
      icon={CalendarIcon}
      title={t("title")}
      href="/calendar"
      editing={editing}
      bodyClassName={loading ? "animate-pulse" : undefined}
    >
      {!loading && (
        <TooltipProvider>
          <WeekView
            fit
            firstDay={first}
            currentDate={first}
            selectedDate={null}
            events={events}
            onSelectDate={openDay}
            onSelectEvent={openEvent}
            holidayMarkers={holidayMarkers}
            schoolBreaks={breaks}
            taskMarkers={taskMarkers}
            now={familyNow(home.zone)}
          />
        </TooltipProvider>
      )}
    </HomeCard>
  );
}
