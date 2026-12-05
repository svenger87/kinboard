"use client";

import { useMemo } from "react";
import { motion } from "framer-motion";
import { Calendar, ChevronRight } from "lucide-react";
import { addDays, endOfDay, isSameDay } from "date-fns";
import { useTranslations } from "next-intl";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import Link from "next/link";
import { useHolidayEntries, usePeople, useTodos } from "@/hooks";
import { useHomeEvents } from "@/hooks/use-home-data";
import { eventTaskOccurrences } from "@/lib/task-events";
import { entryListDay, HOLIDAY_COLOR, keyToDate } from "@/lib/holiday-entries";
import { toLocalDateKey } from "@/lib/local-date";
import { WidgetCard } from "@/components/widget-card";
import { EventPill } from "@/components/event-pill";
import { useTimeFormat } from "@/hooks/use-time-format";
import { useIntlLocale } from "@/hooks/use-intl-locale";
import { formatDay } from "@/lib/format-day";
import { eventLocalRange } from "@/lib/all-day";
import { familyNow } from "@/lib/family-wall-time";
import { HOME_EVENT_DAYS } from "@/lib/home-data";

interface UpcomingEventsProps {
  maxEvents?: number;
  className?: string;
}

function EventSkeleton() {
  return (
    <div className="flex items-center gap-3">
      <Skeleton className="size-10 rounded-full" />
      <div className="flex-1 flex flex-col gap-2">
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-3 w-1/2" />
      </div>
    </div>
  );
}

function UpcomingEventsSkeleton() {
  const t = useTranslations("upcomingEvents");
  return (
    <Card aria-label={t("loadingAria")} aria-busy="true">
      <CardHeader className="pb-3">
        <div className="flex items-center gap-2">
          <Skeleton className="size-5 rounded" />
          <Skeleton className="h-5 w-24" />
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <EventSkeleton />
        <EventSkeleton />
        <EventSkeleton />
      </CardContent>
    </Card>
  );
}

export function UpcomingEvents({
  maxEvents = 5,
  className = "",
}: UpcomingEventsProps) {
  const { formatTime } = useTimeFormat();
  const t = useTranslations("upcomingEvents");
  const tCalendar = useTranslations("calendar");
  const intlLocale = useIntlLocale();
  // Today and the next 14 days: Home's shared events window, keyed on the
  // day so a kiosk that runs for days follows it. The bins and the week
  // overview read the same request (hooks/use-home-data.ts).
  const { today, zone, data: events, isLoading, isError } = useHomeEvents();
  // The window as the family's wall time (#700): its today to the end of the fortnight.
  const windowStart = useMemo(() => new Date(today), [today]);
  const windowEnd = useMemo(() => endOfDay(addDays(windowStart, HOME_EVENT_DAYS)), [windowStart]);
  // Public and school holidays, behind the calendar's holiday switch; one a
  // holiday calendar already lists is not listed twice.
  const todayKey = toLocalDateKey(windowStart);
  const { entries: holidays } = useHolidayEntries(todayKey, toLocalDateKey(windowEnd), events, { eventList: true });
  const { data: people } = usePeople();
  // The tasks flagged for this list one by one (their dialog's "Show under
  // Events on Home"). The Tasks widget reads the same query, so Home asks once.
  const { data: todos } = useTodos();

  // Transform events to display format
  const calendarEvents = useMemo(() => (events || []).filter((event) => !event.calendar?.is_waste_collection).map((event) => {
    // Use event's person_id first, then fall back to calendar's person_id
    const personId = event.person_id || event.calendar?.person_id;
    const person = personId ? people?.find((p) => p.id === personId) : undefined;
    return {
      id: event.id,
      title: event.title,
      // An all-day event on its own date (#733).
      start: eventLocalRange(event, zone).start,
      color: person?.color || event.calendar?.color || "#3b82f6",
      allDay: event.all_day ?? false,
      holiday: false,
    };
  }), [events, people, zone]);

  // Holidays are all-day items. A school break already under way is filed
  // under today, with the day it ends, so it is not lost before the window.
  const holidayEvents = useMemo(
    () =>
      holidays.map((h) => ({
        id: h.id,
        title: [
          h.emoji ? `${h.emoji} ${h.title}` : h.title,
          h.endKey > h.startKey
            ? t("holidayUntil", { date: formatDay(keyToDate(h.endKey), intlLocale, "weekdayDayMonthCompact") })
            : null,
        ]
          .filter(Boolean)
          .join(" · "),
        start: entryListDay(h, todayKey),
        color: HOLIDAY_COLOR,
        allDay: true,
        holiday: true,
      })),
    [holidays, todayKey, t, intlLocale],
  );

  // The flagged tasks join the list once each, at their next day in the
  // window, as all-day items (lib/task-events.ts). "Treat tasks as events" is
  // not consulted: it lists every task elsewhere, and here the checkbox picks.
  const displayEvents = useMemo(() => {
    // Holidays first: on a tie the sort keeps them ahead of the day's events.
    const withHolidays = [...holidayEvents, ...calendarEvents].sort((a, b) => a.start.getTime() - b.start.getTime());
    const tasks = eventTaskOccurrences(
      todos ?? [],
      people ?? [],
      windowStart,
      windowEnd,
      "hsl(var(--muted-foreground))",
      familyNow(zone),
    ).map((o) => ({
      id: o.id,
      title: o.personName
        ? tCalendar("markers.taskTitleWithPerson", { title: o.title, person: o.personName })
        : tCalendar("markers.taskTitle", { title: o.title }),
      start: o.date,
      color: o.color,
      allDay: true,
      holiday: false,
    }));
    return [...withHolidays, ...tasks].sort((a, b) => a.start.getTime() - b.start.getTime());
  }, [calendarEvents, holidayEvents, todos, people, windowStart, windowEnd, zone, tCalendar]);

  if (isLoading) {
    return <UpcomingEventsSkeleton />;
  }

  if (isError) {
    return (
      <Card className={`accent-border-top h-full ${className}`}>
        <CardContent className="flex flex-col gap-4 p-4">
          <div className="flex items-center gap-3">
            <span className="icon-badge">
              <Calendar className="size-5" strokeWidth={1.75} aria-hidden="true" />
            </span>
            <h3 className="flex-1 font-display text-lg font-semibold leading-tight">{t("title")}</h3>
          </div>
          <div className="flex flex-col items-center justify-center py-4 text-muted-foreground">
            <Calendar className="size-8 mb-2 text-destructive/40" />
            <p className="text-sm">{t("errorMessage")}</p>
          </div>
        </CardContent>
      </Card>
    );
  }

  const container = {
    hidden: { opacity: 0 },
    show: {
      opacity: 1,
      transition: {
        staggerChildren: 0.1,
      },
    },
  };

  const item = {
    hidden: { opacity: 0, y: 6 },
    show: { opacity: 1, y: 0, transition: { duration: 0.22 } },
  };

  return (
    <WidgetCard
      icon={Calendar}
      title={t("title")}
      headerRight={
        <Link
          href="/calendar"
          className="rounded-lg p-1 transition-colors hover:bg-accent/50"
          aria-label={t("viewAllAria")}
        >
          <ChevronRight className="size-4 text-muted-foreground" />
        </Link>
      }
      className={`h-full ${className}`}
    >
      <ScrollArea className="pr-2 sm:max-h-[220px]">
        <motion.div variants={container} initial="hidden" animate="show" className="flex flex-col gap-1.5">
          {(() => {
            const sliced = displayEvents.slice(0, maxEvents);
            // The family's today and tomorrow (#700), as the starts are its wall time.
            const dayLabels = sliced.map((event) =>
              isSameDay(event.start, today)
                ? t("today")
                : isSameDay(event.start, addDays(today, 1))
                  ? t("tomorrow")
                  : formatDay(event.start, intlLocale, "longWeekdayDayMonth"),
            );
            return sliced.map((event, i) => {
              const dayLabel = dayLabels[i];
              const showSeparator = i === 0 || dayLabels[i - 1] !== dayLabel;
              return (
                <motion.div key={event.id} variants={item} data-holiday={event.holiday ? "true" : undefined}>
                  {showSeparator && (
                    <div className="mb-1.5 mt-2 flex items-center gap-2 first:mt-0">
                      <span className="text-kiosk-label text-2xs">{dayLabel}</span>
                      <div className="h-px flex-1 bg-border/40" />
                    </div>
                  )}
                  <EventPill
                    variant="agenda"
                    title={event.title}
                    color={event.color}
                    time={event.allDay ? undefined : formatTime(event.start)}
                    className={event.holiday ? "bg-amber-400/10" : undefined}
                  />
                </motion.div>
              );
            });
          })()}
          {displayEvents.length === 0 && (
            <div className="flex flex-col items-center justify-center py-8 text-muted-foreground">
              <Calendar className="mb-2 size-10 text-primary/20" strokeWidth={1.75} />
              <p className="text-sm">{t("emptyState")}</p>
            </div>
          )}
        </motion.div>
      </ScrollArea>
      {displayEvents.length > maxEvents && (
        <Link
          href="/calendar"
          className="mt-3 flex items-center justify-center gap-1 border-t border-border/40 pt-3 text-sm text-primary/70 transition-colors hover:text-primary"
        >
          <span>{t("moreCount", { count: displayEvents.length - maxEvents })}</span>
          <ChevronRight className="size-4" />
        </Link>
      )}
    </WidgetCard>
  );
}
