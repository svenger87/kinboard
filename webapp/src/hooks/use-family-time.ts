"use client";

import { useMemo } from "react";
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
 * The zone the board draws in (#700): the family's `timezone` setting
 * (Settings → Language), or undefined -- this device's own -- when the family
 * has not picked one or while the setting loads.
 *
 * Deliberately not useFamilyTimeZone's fallback to the server's zone: an
 * install without `TZ` runs on Europe/Berlin, and a family elsewhere that
 * never picked a zone would otherwise see every calendar time move. Without a
 * setting, every screen keeps showing its own time, as it always did.
 */
export function useFamilyDisplayZone(): string | undefined {
  const { data } = useSetting<unknown>(SETTINGS_KEYS.timezone, null);
  return isValidTimeZone(data) ? data : undefined;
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
