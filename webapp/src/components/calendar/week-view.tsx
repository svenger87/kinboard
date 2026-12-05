"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import {
  format,
  startOfWeek,
  endOfWeek,
  eachDayOfInterval,
  isSameDay,
  getHours,
  getMinutes,
  differenceInMinutes,
  startOfDay,
  endOfDay,
  isWeekend,
  addDays,
} from "date-fns";
import { toLocalDateKey } from "@/lib/local-date";
import type { Holiday } from "@/lib/holidays";
import { holidayLabel } from "@/lib/holidays/label";
import type { HolidayEntry } from "@/lib/holiday-entries";
import { schoolBreakRange, schoolBreaksOn } from "@/lib/calendar-school-breaks";
import { useTranslations } from "next-intl";
import { Card, CardContent } from "@/components/ui/card";
import { personStrongTint, personText } from "@/lib/person-color";
import { layoutDayEvents, visibleHourRange } from "@/lib/calendar-layout";
import { eventCoversDay, lastCoveredInstant, spansSeveralDays } from "@/lib/calendar-event";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useTimeFormat } from "@/hooks/use-time-format";
import { useWeekStart } from "@/hooks/use-week-start";
import { TaskDotMark } from "@/components/calendar/task-dot";
import type { TaskDot } from "@/lib/calendar-markers";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useDateFnsLocale, useIntlLocale } from "@/hooks/use-intl-locale";
import { formatDay } from "@/lib/format-day";

interface CalendarEvent {
  id: string;
  title: string;
  start: Date;
  end: Date;
  allDay: boolean;
  color: string;
  location?: string;
  description?: string;
  person_id?: string;
}

interface WeekViewProps {
  currentDate: Date;
  selectedDate: Date | null;
  events: CalendarEvent[];
  onSelectDate: (date: Date) => void;
  onSelectEvent: (event: CalendarEvent) => void;
  /** Built-in public holidays by local day key; absent when the option is off. */
  holidayMarkers?: Map<string, Holiday>;
  /** School breaks (useHolidayEntries' school entries); absent or empty when the option is off. */
  schoolBreaks?: HolidayEntry[];
  /** Person colours with a task due, by local day key; absent when the option is off. */
  taskMarkers?: Map<string, TaskDot[]>;
  /**
   * The seven days start on this day instead of at the start of
   * currentDate's week: a designed Home's Calendar shows today first.
   */
  firstDay?: Date;
  /**
   * Drawn in a box of a designed Home (RFC-022) instead of on the page: it
   * fills its parent without a card or a scrollbar, the hours share out the
   * height there is, and the text takes the box's roles (home-*), so it
   * follows the box's text size like every Home widget.
   */
  fit?: boolean;
  /**
   * Now on the family's clock (useFamilyTime, #700): which day is today and
   * where the current-time line is. This device's own when absent.
   */
  now?: Date;
}

/**
 * The sizes that differ between the page and a Home box. The page keeps
 * its rem classes; in a box the text follows the box (globals.css's home-*
 * roles), a day's header is a 48px target (RFC-022 §3.3), and the hour
 * column is sized in em.
 */
const PAGE_LOOK = {
  cols: "grid grid-cols-[2.5rem_repeat(7,1fr)] sm:grid-cols-[4rem_repeat(7,1fr)]",
  dayHead: "py-2",
  weekday: "text-xs",
  dayNumber: "text-lg",
  todayCircle: "size-8",
  allDayLabel: "text-3xs sm:text-xs",
  bar: "text-xs",
  more: "text-xs",
  hourLabel: "text-3xs sm:text-xs",
  title: "text-xs",
  meta: "text-3xs",
} as const;
const FIT_LOOK: Record<keyof typeof PAGE_LOOK, string> = {
  cols: "grid grid-cols-[2.6em_repeat(7,minmax(0,1fr))]",
  dayHead: "min-h-[48px] py-[0.15em]",
  weekday: "home-label",
  dayNumber: "home-body",
  todayCircle: "size-[1.7em]",
  allDayLabel: "home-label",
  bar: "home-label",
  more: "home-label",
  hourLabel: "home-label",
  title: "home-label",
  meta: "home-label",
};

const PAGE_HOUR_HEIGHT = 60; // pixels per hour on the page

// Multi-day, and which days an event is on: by its last covered instant,
// so an event ending at 00:00 stays on its own day (lib/calendar-event.ts).
const isMultiDayEvent = spansSeveralDays;
const eventOccursOnDay = eventCoversDay;
const MAX_TASK_DOTS = 4;
/** Gap between side-by-side events, as a fraction of the day column. */
const COLUMN_GAP = 0.02;

export function WeekView({
  currentDate,
  selectedDate,
  events,
  onSelectDate,
  onSelectEvent,
  holidayMarkers,
  schoolBreaks,
  taskMarkers,
  firstDay,
  fit = false,
  now: nowProp,
}: WeekViewProps) {
  const look = fit ? FIT_LOOK : PAGE_LOOK;
  // All-day bars per day before "+n": two in a box, where the hours need the room.
  const maxAllDay = fit ? 2 : 3;
  const { formatTime, formatHourLabel, use24Hour } = useTimeFormat();
  const { weekStartsOn } = useWeekStart();
  const t = useTranslations("calendar");
  const tHolidays = useTranslations("holidays");
  const showsMarkers = Boolean(holidayMarkers || taskMarkers);
  const intlLocale = useIntlLocale();
  const dateLocale = useDateFnsLocale();

  // Get days of the week
  const weekStart = firstDay ? startOfDay(firstDay) : startOfWeek(currentDate, { weekStartsOn });
  const weekEnd = firstDay ? endOfDay(addDays(weekStart, 6)) : endOfWeek(currentDate, { weekStartsOn });
  const weekDays = eachDayOfInterval({ start: weekStart, end: weekEnd });

  // Get all-day and multi-day events for the week
  const allDayAndMultiDayEvents = useMemo(() => {
    return events.filter((e) => e.allDay || isMultiDayEvent(e));
  }, [events]);

  // The week's school breaks, per day, for the all-day row.
  const breaksByDay = weekDays.map((day) =>
    schoolBreaks ? schoolBreaksOn(schoolBreaks, toLocalDateKey(day)) : [],
  );
  const weekHasBreak = breaksByDay.some((breaks) => breaks.length > 0);

  // Get timed events for a specific day (single-day events only)
  const getTimedEventsForDay = (day: Date) => {
    return events.filter(
      (event) => !event.allDay && !isMultiDayEvent(event) && isSameDay(event.start, day)
    );
  };

  // The grid's hour range follows the week's actual events, so a 05:30
  // start or a 22:30 finish stays on screen instead of being drawn
  // outside the container. Defaults to the familiar 6:00–22:00.
  const timedEvents = useMemo(
    () => events.filter((e) => !e.allDay && !isMultiDayEvent(e)),
    [events],
  );
  const { startHour, endHour } = useMemo(
    () => visibleHourRange(timedEvents),
    [timedEvents],
  );
  const hours = useMemo(
    () => Array.from({ length: endHour - startHour }, (_, i) => i + startHour),
    [startHour, endHour],
  );

  // In a box the hours share out the room under the headers: measured, so
  // every text size and every engine counts the same, and nothing scrolls
  // or spills out of the box. A label every `labelEvery` hours when an
  // hour is shorter than a line of text.
  const gridRef = useRef<HTMLDivElement>(null);
  const [fitRoom, setFitRoom] = useState<{ height: number; em: number } | null>(null);
  useLayoutEffect(() => {
    const el = gridRef.current;
    if (!fit || !el) return;
    const read = () => {
      const height = el.clientHeight;
      const em = parseFloat(getComputedStyle(el).fontSize) || 16;
      setFitRoom((prev) => (prev && prev.height === height && prev.em === em ? prev : { height, em }));
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, [fit]);
  // Half a line above the first hour, so its label is not cut off at the top.
  const fitTop = fitRoom ? Math.round(fitRoom.em * 0.5) : 0;
  const HOUR_HEIGHT = fit
    ? fitRoom
      ? Math.max(1, (fitRoom.height - fitTop) / Math.max(1, hours.length))
      : 0
    : PAGE_HOUR_HEIGHT;
  const labelEvery = fit && fitRoom ? Math.max(1, Math.ceil((fitRoom.em * 1.1) / Math.max(1, HOUR_HEIGHT))) : 1;

  // Get all-day/multi-day events for a specific day
  const getAllDayEventsForDay = (day: Date) => {
    return allDayAndMultiDayEvents.filter((event) => eventOccursOnDay(event, day));
  };

  // Calculate event position and height
  const getEventStyle = (event: CalendarEvent) => {
    const eventStartHour = getHours(event.start);
    const startMinute = getMinutes(event.start);
    const duration = differenceInMinutes(event.end, event.start);

    const top =
      (eventStartHour - startHour) * HOUR_HEIGHT + (startMinute / 60) * HOUR_HEIGHT;
    // At least 24px, or in a box whose hours are shorter, an hour.
    const height = Math.max((duration / 60) * HOUR_HEIGHT, fit ? Math.min(24, HOUR_HEIGHT) : 24);

    // The minimum height must not push a late event out of the grid: a
    // 23:45-23:55 block is drawn ending at midnight rather than past it.
    const gridBottom = (endHour - startHour) * HOUR_HEIGHT;
    return { top: Math.max(0, Math.min(top, gridBottom - height)), height };
  };

  // Current time indicator position (computed once per render, no deps needed)
  const now = nowProp ?? new Date();
  const currentTimeTop = (() => {
    const hour = getHours(now);
    const minute = getMinutes(now);
    if (hour < startHour || hour >= endHour) return null;
    return (hour - startHour) * HOUR_HEIGHT + (minute / 60) * HOUR_HEIGHT;
  })();

  const body = (
    <>
      {/* Week Header */}
      <div className={`${look.cols} shrink-0 border-b border-border/30 ${fit ? "pb-[0.3em] mb-[0.3em]" : "pb-2 mb-2"}`}>
        <div /> {/* Time column spacer */}
        {weekDays.map((day) => {
          const isDayToday = isSameDay(day, now);
          const isSelected = selectedDate && isSameDay(day, selectedDate);
          const dayKey = toLocalDateKey(day);
          const holiday = holidayMarkers?.get(dayKey);
          const taskColors = taskMarkers?.get(dayKey) ?? [];

          return (
            <button
              key={day.toISOString()}
              onClick={() => onSelectDate(day)}
              aria-label={[
                format(day, "PPPP", { locale: dateLocale }),
                holiday ? holidayLabel(holiday, tHolidays) : "",
                taskColors.length ? t("markers.tasksDueCount", { count: taskColors.length }) : "",
              ].filter(Boolean).join(" · ")}
              aria-pressed={isSelected ? true : undefined}
              className={`text-center ${look.dayHead} min-w-0 rounded-lg transition-all ${
                isSelected ? "bg-primary/10" : "hover:bg-accent/50"
              }`}
            >
              <div className={`${look.weekday} truncate ${isDayToday ? "text-primary font-medium" : "text-muted-foreground"}`}>
                {format(day, "EEE", { locale: dateLocale })}
              </div>
              <div
                className={`${look.dayNumber} font-medium tabular-nums ${
                  isDayToday
                    ? `${look.todayCircle} mx-auto flex items-center justify-center rounded-full bg-primary text-primary-foreground`
                    : ""
                }`}
              >
                {format(day, "d")}
              </div>
              {/* A fixed-height row whenever markers are on, so headers with
                  and without markers stay aligned. */}
              {showsMarkers && (
                // Wraps rather than spilling into the next day on a phone,
                // where a column is ~40px; the day numbers above stay aligned.
                <div className="flex flex-wrap items-center justify-center gap-0.5 min-h-2.5 mt-1">
                  {holiday && (
                    <span
                      className="size-1.5 sm:size-2 rounded-full bg-amber-400"
                      role="img"
                      aria-label={holidayLabel(holiday, tHolidays)}
                      title={holidayLabel(holiday, tHolidays)}
                    />
                  )}
                  {taskColors.length > 0 && (
                    <span
                      className="flex flex-wrap items-center justify-center gap-0.5"
                      role="img"
                      aria-label={t("markers.tasksDue")}
                      title={t("markers.tasksDue")}
                    >
                      {taskColors.slice(0, MAX_TASK_DOTS).map((dot, i) => (
                            <TaskDotMark key={`${dot.color}-${i}`} dot={dot} className="size-1.5 sm:size-2" />
                          ))}
                      {taskColors.length > MAX_TASK_DOTS && (
                        <span className="text-3xs text-muted-foreground leading-none">
                          +{taskColors.length - MAX_TASK_DOTS}
                        </span>
                      )}
                    </span>
                  )}
                </div>
              )}
            </button>
          );
        })}
      </div>

      {/* All-day and multi-day events row */}
      {(allDayAndMultiDayEvents.length > 0 || weekHasBreak) && (
        <div className={`${look.cols} shrink-0 border-b border-border/30 ${fit ? "pb-[0.3em] mb-[0.3em]" : "pb-2 mb-2"}`}>
          {/* In a box the hour column is too narrow for the word; the bars say it. */}
          <div className={`${look.allDayLabel} text-muted-foreground py-1`}>
            <span className={fit ? "sr-only" : undefined}>{t("weekView.allDayLabel")}</span>
          </div>
          {weekDays.map((day, dayIndex) => {
            const dayEvents = getAllDayEventsForDay(day);
            return (
              <div key={day.toISOString()} className="px-0.5 flex flex-col gap-0.5 min-w-0">
                {/* A school break: one amber strip across its days, above
                    the week's events, named where it begins and on the
                    week's first day when it began before. Not an event --
                    there is nothing to open -- so not a button; the
                    break's days are on the strip's title and, for a screen
                    reader, on its first segment. The segments meet edge to
                    edge (the column's own padding, no more): overlapping
                    like the event bars do, the see-through amber doubled
                    into a seam at every day. */}
                {breaksByDay[dayIndex].map(({ entry, first, last }) => {
                  const named = first || dayIndex === 0;
                  const range = schoolBreakRange(entry, intlLocale);
                  return (
                    <div
                      key={entry.id}
                      data-school-break={entry.title}
                      title={`${entry.title} · ${range}`}
                      aria-hidden={named ? undefined : true}
                      className={`${look.bar} px-1.5 py-1 sm:py-0.5 truncate font-semibold border-y border-dashed border-amber-400/60 bg-amber-400/15 text-amber-400 ${
                        first && last ? "rounded border-x" :
                        first ? "rounded-l border-l -mr-0.5" :
                        last ? "rounded-r border-r -ml-0.5" :
                        "-mx-0.5"
                      }`}
                    >
                      {named ? (
                        <>
                          <span className="sr-only">{t("schoolHolidayLabel")}: </span>
                          {entry.title}
                          <span className="sr-only"> · {range}</span>
                        </>
                      ) : (
                        "\u00A0"
                      )}
                    </div>
                  );
                })}
                {dayEvents.slice(0, maxAllDay).map((event) => {
                  const isStart = isSameDay(event.start, day);
                  const isEnd = isSameDay(lastCoveredInstant(event), day);
                  const isMultiDay = isMultiDayEvent(event);

                  return (
                    <Tooltip key={event.id}>
                      <TooltipTrigger asChild>
                        <div
                          role="button"
                          tabIndex={0}
                          aria-label={`${event.title}, ${formatDay(event.start, intlLocale, "dayMonth")}${isMultiDay ? ` - ${formatDay(event.end, intlLocale, "dayMonth")}` : ""}`}
                          onClick={() => onSelectEvent(event)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              onSelectEvent(event);
                            }
                          }}
                          className={`${look.bar} px-1.5 py-1 sm:py-0.5 truncate cursor-pointer hover:opacity-90 font-semibold focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 outline-none ${
                            isStart && isEnd ? "rounded" :
                            isStart ? "rounded-l -mr-1" :
                            isEnd ? "rounded-r -ml-1" :
                            "-mx-1"
                          }`}
                          style={{
                            backgroundColor: personStrongTint(event.color),
                            color: personText(event.color),
                          }}
                        >
                          {isStart ? event.title : "\u00A0"}
                        </div>
                      </TooltipTrigger>
                      <TooltipContent>
                        <p className="font-medium">{event.title}</p>
                        <p className="text-xs opacity-70">
                          {formatDay(event.start, intlLocale, "dayMonth")}
                          {isMultiDay && ` - ${formatDay(event.end, intlLocale, "dayMonth")}`}
                        </p>
                        {event.location && (
                          <p className="text-xs opacity-70">{event.location}</p>
                        )}
                      </TooltipContent>
                    </Tooltip>
                  );
                })}
                {dayEvents.length > maxAllDay && (
                  <div className={`${look.more} text-muted-foreground text-center`}>
                    +{dayEvents.length - maxAllDay}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Time Grid */}
      {(() => {
        const grid = (
        <div className={`${look.cols} relative`} style={fit ? { marginTop: fitTop } : undefined}>
          {/* Time Labels */}
          <div>
            {hours.map((hour, n) => (
              <div
                key={hour}
                className={`${fit ? "" : "text-xs"} text-muted-foreground text-right pr-2 relative`}
                style={{ height: HOUR_HEIGHT }}
              >
                {n % labelEvery === 0 && (
                <span className={`absolute right-1 sm:right-2 ${fit ? "-top-[0.6em] leading-none" : "-top-2"} ${look.hourLabel}`}>
                  {/* On a narrow screen the gutter shows the hour alone; the
                      12-hour form keeps its AM/PM, because "2" above "2" is
                      not a time of day. */}
                  {use24Hour ? hour.toString().padStart(2, "0") : formatHourLabel(hour)}
                  {use24Hour && !fit && <span className="hidden sm:inline">:00</span>}
                </span>
                )}
              </div>
            ))}
          </div>

          {/* Day Columns */}
          {weekDays.map((day) => {
            const dayEvents = getTimedEventsForDay(day);
            // Events happening at the same time share the column's width
            // instead of covering each other.
            const placements = layoutDayEvents(dayEvents);
            const isDayToday = isSameDay(day, now);

            return (
              <div
                key={day.toISOString()}
                /* Saturday and Sunday are tinted here as they are in the month
                   grid, which had the shading and this view did not — the same
                   week looked like two different calendars depending on which
                   tab you were on. Keyed off the date, never the column index:
                   on a Sunday start the weekend is columns 6 and 7. */
                className={`relative border-l border-border/20 ${
                  isWeekend(day) && !isDayToday ? "bg-muted/30" : ""
                }`}
                style={{ height: hours.length * HOUR_HEIGHT }}
              >
                {/* Hour lines */}
                {hours.map((hour) => (
                  <div
                    key={hour}
                    className="absolute w-full border-t border-border/10"
                    style={{ top: (hour - startHour) * HOUR_HEIGHT }}
                  />
                ))}

                {/* Current time indicator */}
                {isDayToday && currentTimeTop !== null && (
                  <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    className="absolute w-full z-20 flex items-center"
                    style={{ top: currentTimeTop }}
                  >
                    <div className="size-2 rounded-full bg-red-500 -ml-1" />
                    <div className="flex-1 h-0.5 bg-red-500" />
                  </motion.div>
                )}

                {/* Events */}
                {placements.map(({ event, left, width, clusterSize }) => {
                  const { top, height } = getEventStyle(event);
                  // Once a slot is split, there isn't room for the time
                  // line or the location — the title is what matters.
                  const isNarrow = width < 0.5;

                  return (
                    <Tooltip key={event.id}>
                      <TooltipTrigger asChild>
                        <motion.div
                          initial={{ opacity: 0, scale: 0.95 }}
                          animate={{ opacity: 1, scale: 1 }}
                          role="button"
                          tabIndex={0}
                          aria-label={`${event.title}, ${formatTime(event.start)} - ${formatTime(event.end)}${event.location ? `, ${event.location}` : ""}${clusterSize > 1 ? `, ${t("weekView.overlapAria", { count: clusterSize - 1 })}` : ""}`}
                          onClick={() => onSelectEvent(event)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              onSelectEvent(event);
                            }
                          }}
                          className="absolute p-1 sm:p-1.5 rounded cursor-pointer hover:opacity-90 hover:z-20 transition-opacity overflow-hidden z-10 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:z-20"
                          style={{
                            top,
                            height,
                            // Percentages of the day column: `left-1
                            // right-1` would put every event in the same
                            // place, so concurrent events used to hide
                            // each other completely.
                            left: `calc(${left * 100}% + 2px)`,
                            width: `calc(${Math.max(width - COLUMN_GAP, 0.1) * 100}% - 2px)`,
                            backgroundColor: personStrongTint(event.color),
                            borderLeft: `3px solid ${event.color}`,
                            color: personText(event.color),
                          }}
                        >
                          <p className={`${look.title} font-semibold truncate leading-tight`}>
                            {event.title}
                          </p>
                          {height > 40 && !isNarrow && (
                            <p className={`${look.meta} tabular-nums opacity-80 truncate`}>
                              {/* A day column in a box has room for the start; the tooltip and the label have both. */}
                              {fit ? formatTime(event.start) : <>{formatTime(event.start)} - {formatTime(event.end)}</>}
                            </p>
                          )}
                          {height > 60 && !isNarrow && event.location && (
                            <p className={`${look.meta} opacity-70 truncate`}>
                              {event.location}
                            </p>
                          )}
                        </motion.div>
                      </TooltipTrigger>
                      <TooltipContent>
                        <p className="font-medium">{event.title}</p>
                        <p className="text-xs opacity-70">
                          {formatTime(event.start)} -{" "}
                          {formatTime(event.end)}
                        </p>
                        {event.location && (
                          <p className="text-xs opacity-70">{event.location}</p>
                        )}
                      </TooltipContent>
                    </Tooltip>
                  );
                })}
              </div>
            );
          })}
        </div>
        );
        return fit ? (
          <div ref={gridRef} className="relative min-h-0 flex-1 overflow-hidden" data-week-grid>
            {fitRoom && grid}
          </div>
        ) : (
          <ScrollArea className="h-[calc(100vh-400px)]">{grid}</ScrollArea>
        );
      })()}
    </>
  );

  if (fit) {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-week-view data-fit>
        {body}
      </div>
    );
  }
  return (
    <Card className="overflow-hidden" data-week-view>
      <CardContent className="p-4">{body}</CardContent>
    </Card>
  );
}
