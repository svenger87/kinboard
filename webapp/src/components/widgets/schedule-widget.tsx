"use client";

import { useState, useEffect, useMemo } from "react";
import { useFamilyDisplayZone } from "@/hooks/use-family-time";
import { toFamilyWall } from "@/lib/family-wall-time";
import { motion } from "framer-motion";
import {
  GraduationCap,
  Clock,
  Calculator,
  BookOpen,
  Languages,
  Dumbbell,
  Music,
  Palette,
  Atom,
  FlaskConical,
  Leaf,
  Landmark,
  Globe,
  Church,
  PartyPopper,
  ChevronRight,
  type LucideIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { WidgetLoadFailed } from "@/components/widget-card";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import Link from "next/link";
import { personText, personTint } from "@/lib/person-color";
import { useTranslations } from "next-intl";
import { useSchedules, usePeople } from "@/hooks";
import { useSchoolBreaks } from "@/hooks/use-school-days";
import { addDays, toLocalDateKey } from "@/lib/local-date";
import { dayOfWeekOf, nextSchoolDay, NEXT_SCHOOL_DAY_HORIZON, schoolDayStatusOn } from "@/lib/school-day-rule";
import { keyToDate } from "@/lib/holiday-entries";
import { useSetting } from "@/hooks";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { DEFAULT_SCHEDULE_WIDGET_SETTINGS, type ScheduleWidgetSettings } from "@/types/widgets";
import { useTimeFormat } from "@/hooks/use-time-format";
import { useIntlLocale } from "@/hooks/use-intl-locale";
import { formatDay } from "@/lib/format-day";

export interface TimeSlot {
  period: number;
  start: string;
  end: string;
  subject: string;
  room?: string;
}

interface ScheduleWidgetProps {
  personId?: string;
  className?: string;
}

// Subject colors and icons
const SUBJECT_CONFIG: Record<string, { color: string; icon: LucideIcon }> = {
  Mathe: { color: "#3b82f6", icon: Calculator },
  Mathematik: { color: "#3b82f6", icon: Calculator },
  Deutsch: { color: "#ef4444", icon: BookOpen },
  Englisch: { color: "#f97316", icon: Languages },
  Sport: { color: "#22c55e", icon: Dumbbell },
  Musik: { color: "#a855f7", icon: Music },
  Kunst: { color: "#ec4899", icon: Palette },
  Physik: { color: "#06b6d4", icon: Atom },
  Chemie: { color: "#84cc16", icon: FlaskConical },
  Bio: { color: "#10b981", icon: Leaf },
  Biologie: { color: "#10b981", icon: Leaf },
  Geschichte: { color: "#8b5cf6", icon: Landmark },
  Erdkunde: { color: "#14b8a6", icon: Globe },
  Geographie: { color: "#14b8a6", icon: Globe },
  Religion: { color: "#f59e0b", icon: Church },
  Ethik: { color: "#f59e0b", icon: Church },
  default: { color: "#6b7280", icon: GraduationCap },
};

export function getSubjectColor(subject: string): string {
  return SUBJECT_CONFIG[subject]?.color || SUBJECT_CONFIG.default.color;
}

export function getSubjectIcon(subject: string): LucideIcon {
  return SUBJECT_CONFIG[subject]?.icon || SUBJECT_CONFIG.default.icon;
}

// `now` in each of these is the family's wall time (lib/family-wall-time.ts,
// #700): lessons are "HH:MM" on the family's clock.
function getCurrentPeriod(schedule: TimeSlot[], now: Date): number | null {
  const currentTime = `${now.getHours().toString().padStart(2, "0")}:${now.getMinutes().toString().padStart(2, "0")}`;

  for (const slot of schedule) {
    if (currentTime >= slot.start && currentTime <= slot.end) {
      return slot.period;
    }
  }
  return null;
}

export function getPeriodProgress(slot: TimeSlot, now: Date): number {
  const [startH, startM] = slot.start.split(":").map(Number);
  const [endH, endM] = slot.end.split(":").map(Number);
  const startMinutes = startH * 60 + startM;
  const endMinutes = endH * 60 + endM;
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const total = endMinutes - startMinutes;
  if (total <= 0) return 0;
  return Math.min(100, Math.max(0, ((nowMinutes - startMinutes) / total) * 100));
}

export function getRemainingMinutes(slot: TimeSlot, now: Date): number {
  const [endH, endM] = slot.end.split(":").map(Number);
  const endMinutes = endH * 60 + endM;
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  return Math.max(0, endMinutes - nowMinutes);
}

function getNextPeriod(schedule: TimeSlot[], now: Date): TimeSlot | null {
  const currentTime = `${now.getHours().toString().padStart(2, "0")}:${now.getMinutes().toString().padStart(2, "0")}`;

  const upcoming = schedule
    .filter((slot) => slot.start > currentTime)
    .sort((a, b) => a.start.localeCompare(b.start));

  return upcoming[0] || null;
}

function ScheduleWidgetSkeleton() {
  const t = useTranslations("scheduleWidget");
  return (
    <Card aria-label={t("loadingAria")} aria-busy="true">
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Skeleton className="size-5 rounded" />
            <Skeleton className="h-5 w-24" />
          </div>
          <Skeleton className="h-5 w-16 rounded-full" />
        </div>
      </CardHeader>
      <CardContent>
        <Skeleton className="h-24 w-full rounded-xl" />
        <div className="flex gap-2 mt-4">
          <Skeleton className="h-5 w-16 rounded-full" />
          <Skeleton className="h-5 w-20 rounded-full" />
        </div>
      </CardContent>
    </Card>
  );
}

/** What the schedule reads in common with Home: the family's people, from HomeDataProvider in a designed Home (RFC-022). */
export interface ScheduleSource {
  people: ReturnType<typeof usePeople>["data"];
  isLoading: boolean;
  isError?: boolean;
}

/**
 * One child's school day as the schedule card shows it: whose it is, the
 * lessons of today (or, in the evening, of the next school day), the one
 * running now and the next, or why there is no school. The card and the
 * schedule in a designed Home's box (components/layouts/home-widgets/
 * schedule.tsx) both draw from this. Without `propPersonId` it is the
 * selected child's, else the first child's; `shared` hands over Home's
 * people instead of asking for them.
 */
export function useScheduleDay(propPersonId: string | undefined, shared?: ScheduleSource) {
  const t = useTranslations("scheduleWidget");
  const intlLocale = useIntlLocale();
  // The family's clock (#700): which day it is, whether the evening preview
  // is on, and which lesson is running. Ticks every minute as an instant.
  const zone = useFamilyDisplayZone();
  const [tick, setTick] = useState(() => Date.now());
  const currentTime = useMemo(() => toFamilyWall(tick, zone), [tick, zone]);
  const [selectedChildId, setSelectedChildId] = useState<string | null>(null);
  const ownPeople = usePeople({ enabled: !shared });
  const people = shared ? shared.people : ownPeople.data;
  const loadingPeople = shared ? shared.isLoading : ownPeople.isLoading;
  const peopleFailed = shared ? !!shared.isError : ownPeople.isError;

  // Get all children for the selector
  const children = people?.filter((p) => p.is_child) || [];

  // If no personId provided, auto-select first child or use selected child
  const firstChild = children[0];
  const personId = propPersonId || selectedChildId || firstChild?.id;

  const { data: schedules, isLoading: loadingSchedules, isError: schedulesFailed } = useSchedules(personId);
  const { data: widgetSettings } = useSetting<ScheduleWidgetSettings>(SETTINGS_KEYS.scheduleWidget, DEFAULT_SCHEDULE_WIDGET_SETTINGS);

  // Which days have no school: the server's rule (lib/school-day-rule.ts),
  // fed the family's holidays, from today to as far as the next-school-day
  // preview looks. The family's date, as the rest of the widget uses.
  const todayKey = toLocalDateKey(currentTime);
  const { breaks, isLoading: loadingBreaks } = useSchoolBreaks(
    todayKey,
    addDays(todayKey, NEXT_SCHOOL_DAY_HORIZON),
  );

  // Update every minute
  useEffect(() => {
    const interval = setInterval(() => setTick(Date.now()), 60000);
    return () => clearInterval(interval);
  }, []);

  // Waiting for the holidays too: lessons first and a day off a moment later
  // would flash a timetable nobody has today (the card shows its skeleton).
  const loading = loadingSchedules || loadingPeople || loadingBreaks;
  // Failed, with nothing loaded: without the people the card would say no
  // child is set up, without the timetable that there are no lessons today.
  const failed = (peopleFailed && !people) || (schedulesFailed && !schedules);

  // day_of_week is JavaScript's: 0 = Sunday … 6 = Saturday.
  const nowTime = `${currentTime.getHours().toString().padStart(2, "0")}:${currentTime.getMinutes().toString().padStart(2, "0")}`;
  const tomorrowFrom = widgetSettings?.tomorrowFrom ?? DEFAULT_SCHEDULE_WIDGET_SETTINGS.tomorrowFrom!;
  const previewNextDay = tomorrowFrom !== "off" && nowTime >= tomorrowFrom;

  // Today, by the same rule as the server's "school tomorrow": a weekend, a
  // school break, a holiday-calendar event or a public holiday is no school.
  const today = schoolDayStatusOn(todayKey, breaks);
  let dbDay = today.school_day ? dayOfWeekOf(todayKey) : -1;

  // In the evening, the next day there is school and this child has lessons:
  // past the weekend, and past every holiday and break, not just Saturday and Sunday.
  const hasLessons = (dow: number) =>
    !!schedules?.some((schedule) => schedule.day_of_week === dow && Array.isArray(schedule.time_slots) && schedule.time_slots.length > 0);
  const next = previewNextDay && schedules?.length ? nextSchoolDay(todayKey, breaks, { hasLessons }) : null;
  if (next) dbDay = dayOfWeekOf(next.date);
  const nextLabel = !next
    ? null
    : next.date === addDays(todayKey, 1)
      ? t("nextSchoolDay")
      : t("nextSchoolDayOn", {
          date: formatDay(keyToDate(next.date), intlLocale, "weekdayDayMonthCompact"),
        });

  // Find schedule for today
  const todayScheduleData = schedules?.find((s) => s.day_of_week === dbDay);
  const todaySchedule: TimeSlot[] = todayScheduleData?.time_slots
    ? (Array.isArray(todayScheduleData.time_slots)
        ? (todayScheduleData.time_slots as unknown as TimeSlot[])
        : [])
    : [];

  // Get person details
  const person = people?.find((p) => p.id === personId);
  const personName = person?.name || t("title");
  const personColor = person?.color || "#a855f7";

  const currentPeriod = getCurrentPeriod(todaySchedule, currentTime);
  const nextPeriod = getNextPeriod(todaySchedule, currentTime);
  const currentSlot = todaySchedule.find((s) => s.period === currentPeriod);

  // Check if school day is over
  const lastSlot = todaySchedule[todaySchedule.length - 1];
  const timeNow = `${currentTime.getHours().toString().padStart(2, "0")}:${currentTime.getMinutes().toString().padStart(2, "0")}`;
  const schoolOver = lastSlot && timeNow > lastSlot.end;

  // A day off, unless the evening preview has moved on to the next school day.
  const dayOff = next ? null : today.school_day ? null : today;
  const isWeekend = dayOff?.reason === "weekend";
  const noScheduleToday = todaySchedule.length === 0;

  return {
    /** Now on the family's clock, for the lesson's progress and minutes left. */
    now: currentTime,
    loading,
    failed,
    personId,
    children,
    setSelectedChildId,
    person,
    personName,
    personColor,
    equalSize: widgetSettings?.equalSize ?? false,
    next,
    nextLabel,
    todaySchedule,
    currentSlot,
    nextPeriod,
    schoolOver,
    dayOff,
    isWeekend,
    noScheduleToday,
  };
}

export function ScheduleWidget({
  personId: propPersonId,
  className = "",
}: ScheduleWidgetProps) {
  // Period times are stored as "HH:MM" and were printed raw, so they stayed
  // 24-hour whatever Settings → Design said (issue #244). Same renderer the
  // weather widget uses for sunrise and sunset.
  const { formatWallClock } = useTimeFormat();
  const t = useTranslations("scheduleWidget");
  const {
    now,
    loading,
    failed,
    personId,
    children,
    setSelectedChildId,
    person,
    personName,
    personColor,
    equalSize,
    next,
    nextLabel,
    todaySchedule,
    currentSlot,
    nextPeriod,
    schoolOver,
    dayOff,
    isWeekend,
    noScheduleToday,
  } = useScheduleDay(propPersonId);

  if (loading) {
    return <ScheduleWidgetSkeleton />;
  }

  if (failed) {
    return <WidgetLoadFailed icon={GraduationCap} title={t("title")} message={t("errorMessage")} className={className} />;
  }

  // No child configured
  if (!personId) {
    return (
      // Deliberately NOT h-full. An unconfigured widget was taking a full grid
      // cell in prime position on the wall, and because a taller neighbour set
      // the row height it also left a ~500x230px hole beside it (audit KB-06).
      // A compact card states the same thing and lets the grid pack around it.
      <Card className={`accent-border-top ${className}`}>
        <CardContent className="flex items-center gap-3 p-4">
          <span className="icon-badge shrink-0">
            <GraduationCap className="size-5" strokeWidth={1.75} />
          </span>
          <div className="min-w-0">
            <p className="font-display text-base font-semibold leading-tight">{t("title")}</p>
            <p className="text-xs text-muted-foreground">{t("noChildTitle")}</p>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <TooltipProvider>
    <motion.div
      initial={{ opacity: 0, scale: 0.95 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.5, delay: 0.4 }}
    >
      <Card className={`accent-border-top h-full ${className}`}>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="flex min-w-0 items-center gap-2 font-display text-lg font-semibold">
              <span className="icon-badge shrink-0">
                <GraduationCap className="size-5 text-primary" strokeWidth={1.75} />
              </span>
              <span className="truncate">{t("title")}</span>
            </CardTitle>
            <div className="flex shrink-0 items-center gap-2">
              {/* Only an unpinned card gets the child switcher. `personId` below
                  resolves as `propPersonId || selectedChildId || firstChild?.id`,
                  so on a card the dashboard pinned to one child (the per-child
                  option from discussion #264) the prop always wins and these
                  buttons would set state nothing reads — controls on the wall
                  that visibly do nothing. Pinned cards show the name badge. */}
              {!propPersonId && children.length > 1 ? (
                <div className="flex gap-1">
                  {children.map((child) => (
                    <button
                      key={child.id}
                      onClick={() => setSelectedChildId(child.id)}
                      className={`text-xs px-2 py-0.5 rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:ring-offset-1 focus-visible:ring-offset-background ${
                        child.id === personId
                          ? "font-medium"
                          : "opacity-50 hover:opacity-80"
                      }`}
                      style={{
                        // Raw colour as text on a tint of itself measured
                        // 2.1-3.4:1 in dark mode; personText/personTint flip
                        // with the theme. The border is non-text (3:1) so it
                        // keeps the identity colour unmodified.
                        borderColor: child.color || personColor,
                        color: personText(child.color || personColor),
                        backgroundColor:
                          child.id === personId
                            ? personTint(child.color || personColor)
                            : "transparent",
                      }}
                      aria-label={t("childSelectAria", { name: child.name })}
                      aria-pressed={child.id === personId}
                    >
                      {child.name}
                    </button>
                  ))}
                </div>
              ) : person ? (
                <Badge
                  variant="outline"
                  style={{ borderColor: personColor, color: personColor }}
                >
                  {personName}
                </Badge>
              ) : null}
              <Tooltip>
                <TooltipTrigger asChild>
                  <Link
                    href="/schedule"
                    className="p-1 rounded-lg hover:bg-accent/50 transition-colors"
                    aria-label={t("viewAllAria")}
                  >
                    <ChevronRight className="size-4 text-muted-foreground" />
                  </Link>
                </TooltipTrigger>
                <TooltipContent>
                  <p>{t("viewAllTooltip")}</p>
                </TooltipContent>
              </Tooltip>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {nextLabel && !noScheduleToday && (
            <p className="mb-3 text-sm font-medium text-primary" data-next-school-day={next?.date}>{nextLabel}</p>
          )}
          {dayOff?.reason === "holiday" ? (
            /* A holiday or a school break: named, never the weekday's lessons */
            <div className="text-center py-4" data-day-off={dayOff.date}>
              <PartyPopper className="size-8 mx-auto mb-2 text-primary/60" strokeWidth={1.75} />
              <p className="font-medium break-words line-clamp-2">{dayOff.holiday || t("noSchoolToday")}</p>
              {dayOff.holiday ? <p className="text-sm text-muted-foreground">{t("noSchoolToday")}</p> : null}
            </div>
          ) : isWeekend ? (
            /* Weekend */
            <div className="text-center py-4">
              <PartyPopper className="size-8 mx-auto mb-2 text-primary/60" strokeWidth={1.75} />
              <p className="text-muted-foreground">{t("weekend")}</p>
            </div>
          ) : noScheduleToday ? (
            /* No schedule configured */
            <div className="text-center py-4">
              <GraduationCap className="size-8 mx-auto mb-2 text-primary/20" />
              <p className="text-muted-foreground text-sm">{t("noScheduleToday")}</p>
            </div>
          ) : equalSize || next ? (
            <div className="space-y-2">
              {todaySchedule.map((slot) => {
                const SubjectIcon = getSubjectIcon(slot.subject);
                return (
                  <div key={slot.period} className="flex items-center gap-3 rounded-lg bg-muted/30 px-3 py-2">
                    <SubjectIcon className="size-5 shrink-0" style={{ color: getSubjectColor(slot.subject) }} />
                    <span className="min-w-0 flex-1 truncate font-medium">{slot.subject}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{formatWallClock(slot.start)}–{formatWallClock(slot.end)}</span>
                  </div>
                );
              })}
            </div>
          ) : schoolOver ? (
            /* School day over */
            <div className="text-center py-4">
              <PartyPopper className="size-8 mx-auto mb-2 text-primary/60" strokeWidth={1.75} />
              <p className="text-muted-foreground">{t("schoolOver")}</p>
            </div>
          ) : currentSlot ? (
            /* Currently in class */
            <div className="flex flex-col gap-4" aria-live="polite" aria-atomic="true">
              {/* Current class */}
              <div
                className="p-4 rounded-xl"
                style={{
                  backgroundColor: `${getSubjectColor(currentSlot.subject)}15`,
                  borderLeft: `4px solid ${getSubjectColor(currentSlot.subject)}`,
                }}
              >
                <div className="flex items-center gap-2 mb-1">
                  <Badge style={{ backgroundColor: getSubjectColor(currentSlot.subject) }}>
                    {t("nowBadge")}
                  </Badge>
                  <span className="text-xs text-muted-foreground">
                    {t("periodNumber", { period: currentSlot.period })}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {(() => {
                    const SubjectIcon = getSubjectIcon(currentSlot.subject);
                    return <SubjectIcon className="size-5" style={{ color: getSubjectColor(currentSlot.subject) }} />;
                  })()}
                  <p className="text-xl font-medium">{currentSlot.subject}</p>
                </div>
                <div className="flex items-center gap-3 mt-1 text-sm text-muted-foreground">
                  <span className="flex items-center gap-1">
                    <Clock className="size-3" />
                    {formatWallClock(currentSlot.start)} - {formatWallClock(currentSlot.end)}
                  </span>
                  {currentSlot.room && <span>{t("roomLabel", { room: currentSlot.room })}</span>}
                  <span className="ml-auto tabular-nums">
                    {t("remainingMinutes", { minutes: getRemainingMinutes(currentSlot, now) })}
                  </span>
                </div>
                {/* Period progress bar */}
                <div className="mt-2.5 h-1 rounded-full bg-black/10 dark:bg-white/10 overflow-hidden">
                  <motion.div
                    className="h-full rounded-full"
                    style={{ backgroundColor: getSubjectColor(currentSlot.subject) }}
                    initial={{ width: 0 }}
                    animate={{ width: `${getPeriodProgress(currentSlot, now)}%` }}
                    transition={{ duration: 0.8, ease: "easeOut" }}
                  />
                </div>
              </div>

              {/* Next class */}
              {nextPeriod && (
                <div className="flex items-center gap-3 text-sm">
                  <span className="text-muted-foreground">{t("afterCurrent")}</span>
                  <div className="flex items-center gap-2">
                    {(() => {
                      const NextIcon = getSubjectIcon(nextPeriod.subject);
                      return <NextIcon className="size-4" style={{ color: getSubjectColor(nextPeriod.subject) }} />;
                    })()}
                    <span className="font-medium">{nextPeriod.subject}</span>
                    <span className="text-muted-foreground">{t("atTime", { time: formatWallClock(nextPeriod.start) })}</span>
                  </div>
                </div>
              )}
            </div>
          ) : nextPeriod ? (
            /* Before school or between classes */
            <div className="flex flex-col gap-4">
              <p className="text-sm text-muted-foreground">{t("nextPeriodHeading")}</p>
              <div
                className="p-4 rounded-xl"
                style={{
                  backgroundColor: `${getSubjectColor(nextPeriod.subject)}15`,
                  borderLeft: `4px solid ${getSubjectColor(nextPeriod.subject)}`,
                }}
              >
                <div className="flex items-center gap-2">
                  {(() => {
                    const NextSubjectIcon = getSubjectIcon(nextPeriod.subject);
                    return <NextSubjectIcon className="size-5" style={{ color: getSubjectColor(nextPeriod.subject) }} />;
                  })()}
                  <p className="text-xl font-medium">{nextPeriod.subject}</p>
                </div>
                <div className="flex items-center gap-3 mt-1 text-sm text-muted-foreground">
                  <span className="flex items-center gap-1">
                    <Clock className="size-3" />
                    {formatWallClock(nextPeriod.start)}
                  </span>
                  {nextPeriod.room && <span>{t("roomLabel", { room: nextPeriod.room })}</span>}
                </div>
              </div>

              {/* Remaining classes */}
              <div className="flex flex-wrap gap-1">
                {todaySchedule
                  .filter((s) => s.start > nextPeriod.start)
                  .slice(0, 4)
                  .map((slot) => (
                    <Badge
                      key={slot.period}
                      variant="outline"
                      className="text-xs"
                      style={{
                        borderColor: getSubjectColor(slot.subject),
                        color: getSubjectColor(slot.subject),
                      }}
                    >
                      {slot.subject}
                    </Badge>
                  ))}
              </div>
            </div>
          ) : (
            /* No schedule today */
            <div className="flex flex-col items-center justify-center py-4 text-muted-foreground">
              <BookOpen className="size-8 mb-2 text-primary/20" />
              <p className="text-sm">{t("noLessonsToday")}</p>
            </div>
          )}
        </CardContent>
      </Card>
    </motion.div>
    </TooltipProvider>
  );
}

export { ScheduleWidgetSkeleton };
