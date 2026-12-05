"use client";

import { useSyncExternalStore } from "react";
import { useFamilyTimeZone } from "@/hooks/use-family-time";
import { useSetting, useTodos } from "@/hooks/use-supabase-queries";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { creatureMood, readBedtime, type Bedtime, type CreatureMood } from "@/lib/creature-mood";
import { currentMinute, MINUTE_MS, subscribeMinuteClock } from "@/lib/minute-clock";

// The family's zone with the server's fallback: one rule for the whole board
// since #700, defined beside the board's clock.
export { useFamilyTimeZone };

// On the server, and while hydrating, no time at all: the mood is "normal"
// until the browser knows its clock, so the two never disagree.
const serverMinute = () => 0;

/** The current minute (ms since the epoch / 60 000), shared; 0 on the server. */
export function useMinuteClock(): number {
  return useSyncExternalStore(subscribeMinuteClock, currentMinute, serverMinute);
}

/**
 * The family's creature bedtime (Settings -> Creatures), re-read every minute
 * so a change made on another screen reaches a wall display.
 */
export function useCreatureBedtime(): Bedtime {
  const { data } = useSetting<unknown>(SETTINGS_KEYS.creatureBedtime, null, { refetchInterval: 60_000 });
  return readBedtime(data);
}

/**
 * A child's creature's mood right now (lib/creature-mood.ts): from the
 * family's tasks -- the same todos query every task screen shares, so a tick
 * anywhere turns the creature happy as soon as the list updates -- and the
 * family's clock, re-read each minute.
 */
export function useCreatureMood(personId: string | null | undefined): CreatureMood {
  const minute = useMinuteClock();
  const timeZone = useFamilyTimeZone();
  const bedtime = useCreatureBedtime();
  const { data: tasks } = useTodos({ enabled: Boolean(personId) });
  if (!personId || minute === 0) return "normal";
  return creatureMood({ personId, tasks: tasks ?? [], now: new Date(minute * MINUTE_MS), timeZone, bedtime });
}
