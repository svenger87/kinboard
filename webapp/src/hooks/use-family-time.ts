"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSetting } from "@/hooks/use-supabase-queries";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { isValidTimeZone } from "@/lib/integration-event-input";
import {
  deviceZoneDiffers,
  familyNow,
  familyTodayKey,
  fromFamilyWall,
  toFamilyWall,
} from "@/lib/family-wall-time";

/**
 * The family's time zone in the browser, falling back as lib/family-time.ts
 * does on the server: the family's `timezone` setting, else the server's own
 * (/api/time-zone, asked only when the family has none), else -- while that
 * loads -- undefined, this device's.
 *
 * One rule for the whole board (#700). The reminder jobs, quiet hours, the
 * task "today" and the database's family_time_zone() all fall back to the
 * server's zone, so a family that never picked one gets its reminders, its
 * done tasks and its screens on the same clock. Settings -> Language names
 * that zone on the Automatic choice.
 */
export function useFamilyTimeZone(): string | undefined {
  const { data: saved, isSuccess } = useSetting<unknown>(SETTINGS_KEYS.timezone, null);
  const family = isValidTimeZone(saved) ? saved : null;
  const { data: server } = useQuery({
    queryKey: ["server-time-zone"],
    queryFn: async () => {
      const res = await fetch("/api/time-zone");
      if (!res.ok) throw new Error("Failed to load the server's time zone");
      return ((await res.json()) as { server: string }).server;
    },
    staleTime: Infinity,
    enabled: isSuccess && family === null,
  });
  return family ?? (isValidTimeZone(server) ? server : undefined);
}

/**
 * The zone the board draws in (#700): useFamilyTimeZone's, the same as the
 * reminders and tasks use; undefined (this device's own) only while it loads.
 */
export function useFamilyDisplayZone(): string | undefined {
  return useFamilyTimeZone();
}

export interface FamilyTime {
  /** The family's zone, or undefined for this device's own. */
  zone: string | undefined;
  /** An instant as the family's wall time (lib/family-wall-time.ts). */
  toWall: (instant: Date | string | number) => Date;
  /** A wall time (a time typed on this screen) as the instant it names. */
  fromWall: (wall: Date) => Date;
  /** Now on the family's clock. */
  now: () => Date;
  /** The family's today, `YYYY-MM-DD`. */
  todayKey: () => string;
  /** Whether this device's own clock reads differently right now. */
  deviceDiffers: () => boolean;
}

/** The family's clock, for a screen: see lib/family-wall-time.ts. */
export function useFamilyTime(): FamilyTime {
  const zone = useFamilyDisplayZone();
  return useMemo(
    () => ({
      zone,
      toWall: (instant) => toFamilyWall(instant, zone),
      fromWall: (wall) => fromFamilyWall(wall, zone),
      now: () => familyNow(zone),
      todayKey: () => familyTodayKey(zone),
      deviceDiffers: () => deviceZoneDiffers(zone),
    }),
    [zone],
  );
}
