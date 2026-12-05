"use client";

import { useCallback, useMemo } from "react";
import Link from "next/link";
import { addDays, endOfDay, isSameDay } from "date-fns";
import { useTranslations } from "next-intl";
import { Calendar, ChevronRight } from "lucide-react";
import { ListBox } from "@/components/layouts/list-box";
import { useHomeDataContext } from "@/components/layouts/home-data-context";
import { useHolidayEntries } from "@/hooks";
import { useTimeFormat } from "@/hooks/use-time-format";
import { eventTaskOccurrences } from "@/lib/task-events";
import { entryListDay, HOLIDAY_COLOR, keyToDate } from "@/lib/holiday-entries";
import { toLocalDateKey } from "@/lib/local-date";
import { personText } from "@/lib/person-color";
import type { HomeWidgetProps } from "./shared";
import { HOME_TARGET_H, HomeCard, HomeEmptyLine } from "./frame";
import { useIntlLocale } from "@/hooks/use-intl-locale";
import { formatDay } from "@/lib/format-day";
import { eventLocalRange } from "@/lib/all-day";
import { familyNow } from "@/lib/family-wall-time";
import { HOME_EVENT_DAYS } from "@/lib/home-data";

interface Row {
  id: string;
  title: string;
  start: Date;
  color: string;
  allDay: boolean;
  holiday: boolean;
  /** A calendar event: tapping it opens it on the calendar. Holidays and tasks have no event to open. */
  event: boolean;
  /** The day heading above this row, when it starts a new day. */
  dayLabel: string | null;
}

/**
 * The upcoming events in a box (RFC-022 §3.1): the Events card's list -- the
 * events of Home's shared fortnight, the holidays among them and the tasks
 * flagged for it -- with as many whole rows as fit, then "+n" linking to the
 * calendar. Each event is a 48px target that opens it on the calendar
 * (`/calendar?event=`), its detail dialog over the calendar page.
 */
export function HomeUpcomingEventsWidget({ editing }: HomeWidgetProps) {
  const t = useTranslations("upcomingEvents");
  const tCalendar = useTranslations("calendar");
  const tLayouts = useTranslations("components.layouts");
  const intlLocale = useIntlLocale();
  const { formatTime } = useTimeFormat();
  const { today, zone, events, eventsLoading, eventsError, todos, people } = useHomeDataContext();
  // Home's window as the family's wall time (#700): its today and the end of
  // the fortnight (lib/home-data.ts).
  const windowStart = useMemo(() => new Date(today), [today]);
  const windowEnd = useMemo(() => endOfDay(addDays(windowStart, HOME_EVENT_DAYS)), [windowStart]);

  // The same holidays the Events card lists, from the same window.
  const todayKey = toLocalDateKey(windowStart);
  const { entries: holidays } = useHolidayEntries(todayKey, toLocalDateKey(windowEnd), events, { eventList: true });

  const rows = useMemo<Row[]>(() => {
    const calendarRows = (events || [])
      .filter((event) => !event.calendar?.is_waste_collection)
      .map((event) => {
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
          event: true,
        };
      });
    const holidayRows = holidays.map((h) => ({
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
      event: false,
    }));
    const taskRows = eventTaskOccurrences(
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
      event: false,
    }));
    // Holidays first: on a tie the stable sort keeps them ahead of the day's events.
    const sorted = [...holidayRows, ...calendarRows, ...taskRows].sort((a, b) => a.start.getTime() - b.start.getTime());
    const labels = sorted.map((r) =>
      isSameDay(r.start, today)
        ? t("today")
        : isSameDay(r.start, addDays(today, 1))
          ? t("tomorrow")
          : formatDay(r.start, intlLocale, "longWeekdayDayMonth"),
    );
    return sorted.map((r, i) => ({ ...r, dayLabel: i === 0 || labels[i - 1] !== labels[i] ? labels[i] : null }));
  }, [events, people, holidays, todos, windowStart, windowEnd, zone, todayKey, t, tCalendar, today, intlLocale]);

  const moreLabel = useCallback((count: number) => tLayouts("more", { count }), [tLayouts]);
  const renderMore = useCallback(
    (_n: number, label: string) => (
      <Link
        href="/calendar"
        data-home-list-more
        className={`${HOME_TARGET_H} flex items-center justify-center gap-[0.25em] rounded-[0.5em] home-body font-medium text-primary/80 transition-colors hover:bg-accent/50 hover:text-primary`}
      >
        <span>{label}</span>
        <ChevronRight className="size-[1em]" aria-hidden="true" />
      </Link>
    ),
    [],
  );

  const renderRow = (r: Row) => {
    const body = (
      <>
        {!r.allDay && (
          <span className="shrink-0 home-body font-bold tabular-nums" style={{ color: personText(r.color) }}>
            {formatTime(r.start)}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate home-body font-medium">{r.title}</span>
      </>
    );
    const rowClass = `${HOME_TARGET_H} flex w-full items-center gap-[0.6em] rounded-[0.6em] border border-border px-[0.7em] py-[0.2em] text-left leading-tight elev-sm ${r.holiday ? "bg-amber-400/10" : "bg-card"}`;
    return (
      <div className="pb-[0.25em]" data-holiday={r.holiday ? "true" : undefined}>
        {r.dayLabel && (
          <div className="mb-[0.1em] flex items-center gap-[0.5em] leading-tight">
            <span className="text-kiosk-label home-label">{r.dayLabel}</span>
            <div className="h-px flex-1 bg-border/40" />
          </div>
        )}
        {r.event ? (
          <Link
            href={`/calendar?event=${encodeURIComponent(r.id)}`}
            className={`${rowClass} transition-colors hover:bg-accent/50`}
            style={{ borderLeft: `4px solid ${r.color}` }}
          >
            {body}
          </Link>
        ) : (
          <div className={rowClass} style={{ borderLeft: `4px solid ${r.color}` }}>
            {body}
          </div>
        )}
      </div>
    );
  };

  return (
    <HomeCard icon={Calendar} title={t("title")} href="/calendar" openLabel={t("viewAllAria")} editing={editing} testId="home-widget-upcomingEvents">
      {eventsError ? (
        <HomeEmptyLine text={t("errorMessage")} />
      ) : eventsLoading ? (
        <HomeEmptyLine text={t("loadingAria")} busy />
      ) : (
        // When not even one row fits, the "+n" is hidden too (it would be
        // cut): the title still links to the calendar.
        <div className="size-full [&_[data-list-shown='0']_[data-testid=list-more]]:hidden">
          <ListBox
            items={rows}
            keyOf={(r) => r.id}
            renderItem={renderRow}
            empty={<HomeEmptyLine text={t("emptyState")} />}
            moreLabel={moreLabel}
            renderMore={renderMore}
          />
        </div>
      )}
    </HomeCard>
  );
}
