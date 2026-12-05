"use client";

import { useState, type ReactNode } from "react";
import { motion } from "framer-motion";
import Link from "next/link";
import { User, Calendar, CheckSquare, GraduationCap, AlertCircle, Gift } from "lucide-react";
import { useTranslations } from "next-intl";
import { PersonAvatar } from "@/components/person-avatar";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { usePeople, useTodos, useEvents } from "@/hooks";
import { useTodoPoints } from "@/hooks/use-todo-points";
import { showsPoints } from "@/lib/todo-points";
import { usePocketMoneyAccounts } from "@/hooks/use-pocket-money-accounts";
import { useOwnedItems, usePointTotals, useGrowthPoints } from "@/hooks/use-point-rewards";
import { rewardsHref } from "@/lib/device-owner";
import { ReactingCreature } from "@/components/pocket-money/creature-reaction";
import { creatureStage } from "@/lib/creatures/stage";
import { activeCreatureOf, useCreatures } from "@/hooks/use-creatures";
import { useCreatureMood } from "@/hooks/use-creature-mood";
import { readLook, type CreatureLook } from "@/lib/pocket-money/creatures/look";
import type { AvatarTier } from "@/lib/pocket-money/types";
import { Button } from "@/components/ui/button";
import type { Person, Todo, Event } from "@/types/database";
import { startOfDay, addDays, endOfDay, isAfter } from "date-fns";
import { todayPerson } from "@/lib/todo-turns";
import { useFestivalLook } from "@/hooks/use-festival";
import { useIntlLocale } from "@/hooks/use-intl-locale";
import { formatDay } from "@/lib/format-day";
import { eventLocalRange } from "@/lib/all-day";
import { useFamilyDisplayZone } from "@/hooks/use-family-time";
import { familyNow, familyTodayKey, fromFamilyWall } from "@/lib/family-wall-time";

/** An events row as the events query returns it, with its calendar. */
type EventWithCalendar = NonNullable<ReturnType<typeof useEvents>["data"]>[number];

interface FamilyMembersProps {
  className?: string;
  /**
   * The events to count, when the caller already has them: today to seven
   * days ahead, cut from Home's shared window (RFC-022 step 4). Left out, the
   * widget asks for that week itself, as the built-in Home's block does.
   */
  events?: EventWithCalendar[];
  /**
   * How the members are drawn. "row" (default) is the built-in Home's row.
   * "box" draws them in em of the font size it is given, for a widget that
   * fits them to its box: `stacked` puts the name and counts under the
   * avatar, otherwise beside it. Avatars and targets stay at least 48px.
   */
  variant?: "row" | "box";
  stacked?: boolean;
  /**
   * Box only: draw the name and counts at all (the default). Off in a box
   * too small for them at their text size: the avatars alone, each with its
   * name as its title (the label already names the member).
   */
  labels?: boolean;
}

function getInitials(name: string): string {
  return name
    .split(" ")
    .map((n) => n[0])
    .join("")
    .toUpperCase()
    .slice(0, 2);
}

function isEmojiAvatar(avatar: string | null): boolean {
  if (!avatar) return false;
  return !avatar.startsWith("http") && !avatar.startsWith("data:");
}

function isImageAvatar(avatar: string | null): boolean {
  if (!avatar) return false;
  return avatar.startsWith("http") || avatar.startsWith("data:");
}

function MemberSkeleton() {
  return (
    <div className="flex flex-col items-center gap-2">
      <Skeleton className="size-16 rounded-full" />
      <Skeleton className="h-4 w-12" />
      <Skeleton className="h-3 w-16" />
    </div>
  );
}

function FamilyMembersSkeleton() {
  return (
    <div className="flex items-center justify-center gap-6">
      <MemberSkeleton />
      <MemberSkeleton />
      <MemberSkeleton />
    </div>
  );
}

export function FamilyMembers({ className = "", events: givenEvents, variant = "row", stacked = true, labels = true }: FamilyMembersProps) {
  const t = useTranslations("familyMembers");
  const { data: people, isLoading: loadingPeople, isError: peopleError } = usePeople();
  const { data: todos } = useTodos();
  const { data: pointAwards = [] } = useTodoPoints();
  // A child with a creature (RFC-017): the profile shows it, the points left
  // to spend and a way to their Rewards page.
  const { data: accounts = [] } = usePocketMoneyAccounts();
  const { data: creatures } = useCreatures();
  const { totalsFor } = usePointTotals();
  const { ownedFor } = useOwnedItems();
  // During a festival, its outfit instead of the child's own item (RFC-020 §2.3).
  const festive = useFestivalLook();

  // Only fetch upcoming events (today + next 7 days of the family's, #700)
  const zone = useFamilyDisplayZone();
  const today = startOfDay(familyNow(zone));
  const weekFromNow = endOfDay(addDays(today, 7));
  const { data: ownEvents } = useEvents(fromFamilyWall(today, zone).toISOString(), fromFamilyWall(weekFromNow, zone).toISOString(), { enabled: givenEvents === undefined });
  const todayKey = familyTodayKey(zone);
  const events = givenEvents ?? ownEvents;

  const [selectedPerson, setSelectedPerson] = useState<Person | null>(null);
  const pointThresholds = useGrowthPoints();

  // Filter to only show events that haven't ended yet
  const upcomingEvents = events?.filter((e) => {
    // An all-day event lasts to the end of its last date (#733).
    const eventEnd = eventLocalRange(e, zone).end;
    return isAfter(eventEnd, familyNow(zone));
  });

  if (loadingPeople) {
    return <FamilyMembersSkeleton />;
  }

  // A failed fetch used to fall through to the "no family members yet" empty
  // state below — the same failure-reads-as-truth problem as TodayStrip
  // (audit KB-05). Say it failed instead.
  if (peopleError) {
    return (
      <div className="flex flex-col items-center gap-3 py-8" role="alert">
        <div className="flex size-16 items-center justify-center rounded-full bg-destructive/10">
          <AlertCircle className="size-8 text-destructive" strokeWidth={1.75} />
        </div>
        <p className="text-sm font-medium text-destructive">{t("loadFailed")}</p>
      </div>
    );
  }

  if (!people || people.length === 0) {
    return (
      <div className="flex flex-col items-center gap-4 py-8">
        <div className="size-16 rounded-full bg-muted flex items-center justify-center">
          <User className="size-8 text-muted-foreground" />
        </div>
        <p className="text-sm text-muted-foreground">
          {t("emptyState")}
        </p>
      </div>
    );
  }

  const getMemberStatus = (personId: string) => {
    const personTodos = todos?.filter(
      (t) => todayPerson(t, todayKey) === personId && !t.completed
    );
    // Check event's person_id first, then fall back to calendar's person_id
    const personEvents = upcomingEvents?.filter(
      (e) => (e.person_id || e.calendar?.person_id) === personId
    );
    return {
      todos: personTodos?.length || 0,
      events: personEvents?.length || 0,
    };
  };

  // In a box, the name and counts are one column: under the avatar or beside it.
  const wrapLabel = (label: ReactNode) =>
    variant === "box" ? (
      <span className={`flex flex-col ${stacked ? "items-center" : "items-start"} gap-[0.15em] whitespace-nowrap`}>{label}</span>
    ) : (
      label
    );

  const container = {
    hidden: { opacity: 0 },
    show: {
      opacity: 1,
      transition: { staggerChildren: 0.1, delayChildren: 0.4 },
    },
  };

  const item = {
    hidden: { opacity: 0, scale: 0.92 },
    show: { opacity: 1, scale: 1, transition: { duration: 0.22 } },
  };

  return (
    <TooltipProvider>
      <motion.div
        variants={container}
        initial="hidden"
        animate="show"
        className={variant === "box" ? `flex w-fit shrink-0 items-center gap-[1em] ${className}` : `flex items-center justify-center gap-4 md:gap-6 ${className}`}
      >
        {people.map((member) => {
          const status = getMemberStatus(member.id);

          return (
            <Tooltip key={member.id}>
              <TooltipTrigger asChild>
                <motion.div
                  variants={item}
                  whileTap={{ scale: 0.97 }}
                  onClick={() => setSelectedPerson(member)}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setSelectedPerson(member); } }}
                  role="button"
                  tabIndex={0}
                  aria-label={t("detailsAria", { name: member.name })}
                  title={labels ? undefined : member.name}
                  className={
                    variant === "box"
                      ? `flex min-h-[48px] min-w-[48px] cursor-pointer group rounded-[0.5em] ${stacked ? "flex-col items-center gap-[0.35em]" : "flex-row items-center gap-[0.5em]"}`
                      : "flex flex-col items-center gap-2 cursor-pointer group"
                  }
                >
                  <PersonAvatar
                    name={member.name}
                    color={member.color}
                    avatarUrl={member.avatar_url}
                    size={variant === "box" ? "max(48px, 3.5em)" : 64}
                    className="transition-transform [transition-duration:120ms] group-hover:scale-105 reduce-motion:transition-none reduce-motion:group-hover:scale-100"
                  />
                  {labels && wrapLabel(
                    <>
                      <span className={`${variant === "box" ? "text-[0.8em] leading-tight" : "text-sm"} font-medium text-foreground/90 group-hover:text-foreground transition-colors`}>
                        {member.name}
                      </span>
                      <span className={`${variant === "box" ? "text-[0.72em] leading-tight" : "text-xs"} text-muted-foreground tabular-nums`}>
                        {status.events === 0 && status.todos === 0
                          ? t("statusNothing")
                          : [
                              status.events > 0 ? t("statusEvents", { count: status.events }) : null,
                              status.todos > 0 ? t("statusTasks", { count: status.todos }) : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                      </span>
                    </>,
                  )}
                </motion.div>
              </TooltipTrigger>
              <TooltipContent>
                <p className="text-sm">
                  {t("summaryTooltip", { events: status.events, todos: status.todos })}
                </p>
              </TooltipContent>
            </Tooltip>
          );
        })}
      </motion.div>

      {/* Person Details Dialog */}
      <PersonDetailsDialog
        person={selectedPerson}
        todos={todos?.filter((t) => todayPerson(t, todayKey) === selectedPerson?.id && !t.completed) || []}
        events={upcomingEvents?.filter((e) => (e.person_id || e.calendar?.person_id) === selectedPerson?.id) || []}
        petAvatar={(() => {
          // The child's creature, in their own look, growing with what it
          // grows with -- the same lookup as the points tile.
          if (!selectedPerson?.is_child) return null;
          const creature = activeCreatureOf(creatures, selectedPerson.id);
          if (!creature) return null;
          const stage = creatureStage({
            creature,
            account: accounts.find((a) => a.person_id === selectedPerson.id),
            earnedPoints: totalsFor(selectedPerson.id).earned,
            pointThresholds,
          });
          return { species: creature.species, style: creature.style, look: festive(readLook(creature.look, ownedFor(selectedPerson.id))), tier: stage.tier };
        })()}
        points={(() => {
          if (!selectedPerson) return null;
          // A child with a creature (RFC-017): the points they have to spend,
          // whatever the creature grows with -- rewards are bought with
          // points either way -- and the way to their Rewards page, which
          // needs no pocket-money account.
          const creature = selectedPerson.is_child ? activeCreatureOf(creatures, selectedPerson.id) : undefined;
          if (creature) {
            return {
              value: totalsFor(selectedPerson.id).balance,
              spendable: true,
              rewardsHref: rewardsHref(selectedPerson.id),
            };
          }
          return showsPoints(selectedPerson, pointAwards, todos)
            ? { value: totalsFor(selectedPerson.id).balance, spendable: false, rewardsHref: null }
            : null;
        })()}
        onClose={() => setSelectedPerson(null)}
      />
    </TooltipProvider>
  );
}

interface PersonDetailsDialogProps {
  person: Person | null;
  todos: Todo[];
  events: Event[];
  /**
   * The child's task points, or null when the profile shows none: collected
   * all time, or -- in points mode -- left to spend, with the way to the
   * rewards.
   */
  points: { value: number; spendable: boolean; rewardsHref: string | null } | null;
  /** The child's creature, or null when none is switched on. */
  petAvatar: { species: string; style: string | null | undefined; look: CreatureLook; tier: AvatarTier } | null;
  onClose: () => void;
}

function PersonDetailsDialog({ person, todos, events, points, petAvatar, onClose }: PersonDetailsDialogProps) {
  const zone = useFamilyDisplayZone();
  const t = useTranslations("familyMembers");
  const intlLocale = useIntlLocale();
  // The creature's mood: sleepy at night, happy once today's tasks are done.
  const petMood = useCreatureMood(petAvatar ? person?.id : null);
  if (!person) return null;

  return (
    <Dialog open={!!person} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md p-0 overflow-hidden">
        {/* Colored header banner */}
        <div
          className="relative px-6 pt-6 pb-4"
          style={{
            background: `linear-gradient(135deg, ${person.color}20, ${person.color}08)`,
          }}
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-4">
              <Avatar
                className="size-14 ring-2 ring-white/20 elev-md"
                style={{
                  border: `3px solid ${person.color}`,
                  backgroundColor: `${person.color}20`,
                }}
              >
                {person.avatar_url && isImageAvatar(person.avatar_url) ? (
                  <AvatarImage src={person.avatar_url} alt={person.name} />
                ) : null}
                <AvatarFallback
                  className="text-xl font-medium"
                  style={{
                    backgroundColor: `${person.color}20`,
                    color: person.color,
                  }}
                >
                  {person.avatar_url && isEmojiAvatar(person.avatar_url) ? (
                    <span className="text-3xl">{person.avatar_url}</span>
                  ) : (
                    getInitials(person.name)
                  )}
                </AvatarFallback>
              </Avatar>
              <div className="flex flex-col flex-1 min-w-0">
                <span className="text-xl" style={{ color: person.color }}>{person.name}</span>
                {person.is_child && (
                  <Badge variant="outline" className="w-fit mt-1 text-xs" style={{ borderColor: `${person.color}40`, color: person.color }}>
                    <GraduationCap className="size-3 mr-1" />
                    {t("childBadge")}
                  </Badge>
                )}
              </div>
              {petAvatar && (
                <span data-testid="profile-pet-avatar" className="shrink-0">
                  <ReactingCreature
                    personId={person.id}
                    species={petAvatar.species}
                    tier={petAvatar.tier}
                    style={petAvatar.style}
                    look={petAvatar.look}
                    mood={petMood}
                    size={56}
                    animated={false}
                    // Inside the dialog's title: a name here would be read as part of it.
                    label=""
                  />
                </span>
              )}
            </DialogTitle>
          </DialogHeader>

          {/* Summary stats */}
          <div className="flex gap-3 mt-4">
            <div
              className="flex-1 rounded-xl px-3 py-2 text-center"
              style={{ backgroundColor: `${person.color}15` }}
            >
              <p className="text-lg font-semibold" style={{ color: person.color }}>{events.length}</p>
              <p className="text-2xs text-muted-foreground">{t("statEvents")}</p>
            </div>
            <div
              className="flex-1 rounded-xl px-3 py-2 text-center"
              style={{ backgroundColor: `${person.color}15` }}
            >
              <p className="text-lg font-semibold" style={{ color: person.color }}>{todos.length}</p>
              <p className="text-2xs text-muted-foreground">{t("statTodos")}</p>
            </div>
            {points !== null && (
              <div
                data-testid="profile-points"
                className="flex-1 rounded-xl px-3 py-2 text-center"
                style={{ backgroundColor: `${person.color}15` }}
              >
                <p className="text-lg font-semibold tabular-nums" style={{ color: person.color }}>
                  <span aria-hidden="true">⭐ </span>{points.value}
                </p>
                <p className="text-2xs text-muted-foreground">
                  {points.spendable ? t("statPointsToSpend") : t("statPoints")}
                </p>
              </div>
            )}
          </div>
          {points?.rewardsHref && (
            <Button asChild variant="outline" size="sm" className="mt-3 w-full">
              <Link href={points.rewardsHref} onClick={onClose} data-testid="profile-rewards-link">
                <Gift className="size-4 mr-2" />
                {t("rewardsShortcut")}
              </Link>
            </Button>
          )}
        </div>

        <div className="flex flex-col gap-4 px-6 pb-6 pt-2">
          {/* Todos */}
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-2 mb-2">
              <CheckSquare className="size-3.5" />
              {t("openTodosHeading")}
            </h3>
            {todos.length === 0 ? (
              <p className="text-sm text-muted-foreground/60 italic">{t("todosEmpty")}</p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {todos.slice(0, 5).map((todo) => (
                  <li key={todo.id} className="text-sm flex items-center gap-2.5 py-0.5">
                    <span
                      className="size-2 rounded-full shrink-0"
                      style={{ backgroundColor: person.color }}
                    />
                    <span className="truncate">{todo.title}</span>
                  </li>
                ))}
                {todos.length > 5 && (
                  <li className="text-xs text-muted-foreground pl-[18px]">
                    {t("moreCount", { count: todos.length - 5 })}
                  </li>
                )}
              </ul>
            )}
          </div>

          {/* Events */}
          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-2 mb-2">
              <Calendar className="size-3.5" />
              {t("upcomingEventsHeading")}
            </h3>
            {events.length === 0 ? (
              <p className="text-sm text-muted-foreground/60 italic">{t("eventsEmpty")}</p>
            ) : (
              <ul className="flex flex-col gap-1.5">
                {events.slice(0, 5).map((event) => (
                  <li key={event.id} className="text-sm flex items-center gap-2.5 py-0.5">
                    <span
                      className="size-2 rounded-full shrink-0"
                      style={{ backgroundColor: person.color }}
                    />
                    <span className="truncate flex-1">{event.title}</span>
                    {event.start_at && (
                      <span className="text-xs text-muted-foreground shrink-0">
                        {formatDay(eventLocalRange(event, zone).start, intlLocale, "dayMonth")}
                      </span>
                    )}
                  </li>
                ))}
                {events.length > 5 && (
                  <li className="text-xs text-muted-foreground pl-[18px]">
                    {t("moreCount", { count: events.length - 5 })}
                  </li>
                )}
              </ul>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
