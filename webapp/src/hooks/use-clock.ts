"use client";

import { useState, useEffect, useRef } from "react";
import { useFamilyDisplayZone } from "@/hooks/use-family-time";
import { familyNow } from "@/lib/family-wall-time";

interface ClockState {
  hours: string;
  minutes: string;
  seconds: string;
  /** Now as the family's wall time: for showing (lib/family-wall-time.ts). */
  date: Date;
  /** Now as an instant: for comparing with other instants. */
  instant: Date;
}

/**
 * 12-hour hours, the way a clock face writes them: 1-12, unpadded, with
 * midnight and noon as 12 rather than 0. Padding here would render
 * "03:05 PM", which no 12-hour clock does.
 */
function hoursFor(now: Date, use24Hour: boolean): string {
  if (use24Hour) return now.getHours().toString().padStart(2, "0");
  return (now.getHours() % 12 || 12).toString();
}

/**
 * Hook for real-time clock updates, on the family's clock (#700): `date` is
 * the family's wall time (lib/family-wall-time.ts), so Home's clock, date and
 * greeting read the family's time on a device in another zone. Without a
 * family zone it is this device's clock.
 * @param updateInterval - Update interval in milliseconds (default: 60000ms for minute updates)
 */
export function useClock(
  updateInterval: number = 60000,
  use24Hour: boolean = true,
): ClockState {
  const zone = useFamilyDisplayZone();
  const [time, setTime] = useState<ClockState>(() => {
    const instant = new Date();
    const now = familyNow(zone, instant.getTime());
    return {
      hours: hoursFor(now, use24Hour),
      minutes: now.getMinutes().toString().padStart(2, "0"),
      seconds: now.getSeconds().toString().padStart(2, "0"),
      date: now,
      instant,
    };
  });

  // Track previous values to avoid unnecessary re-renders
  const prevValues = useRef({ hours: "", minutes: "", seconds: "" });

  useEffect(() => {
    let intervalId: NodeJS.Timeout | null = null;
    const showSeconds = updateInterval < 60000;

    const tick = () => {
      const instant = new Date();
      const now = familyNow(zone, instant.getTime());
      const hours = hoursFor(now, use24Hour);
      const minutes = now.getMinutes().toString().padStart(2, "0");
      const seconds = now.getSeconds().toString().padStart(2, "0");

      // Only update state if values actually changed
      const prev = prevValues.current;
      const hoursChanged = hours !== prev.hours;
      const minutesChanged = minutes !== prev.minutes;
      const secondsChanged = seconds !== prev.seconds;

      // If showing seconds, update on any change; otherwise only on hour/minute change
      const shouldUpdate = showSeconds
        ? hoursChanged || minutesChanged || secondsChanged
        : hoursChanged || minutesChanged;

      if (shouldUpdate) {
        prevValues.current = { hours, minutes, seconds };
        setTime({ hours, minutes, seconds, date: now, instant });
      }
    };

    // Draw once, immediately, before waiting for the next boundary.
    //
    // `use24Hour` arrives from a settings query that resolves after first
    // paint, and this effect re-runs when it flips. Without this call the
    // clock kept the format it was first rendered with until the next minute
    // ticked — up to a minute of 24-hour time on a 12-hour household, every
    // cold start, which is exactly what issue #198 describes. `prevValues` is
    // cleared so the tick isn't suppressed as "nothing changed": the digits
    // are the same, the format is not.
    prevValues.current = { hours: "", minutes: "", seconds: "" };
    tick();

    // Calculate time to next boundary for accurate sync
    const msToNextBoundary = showSeconds
      ? 1000 - (Date.now() % 1000)  // Sync to next second
      : 60000 - (Date.now() % 60000);  // Sync to next minute

    const initialTimeout = setTimeout(() => {
      tick();
      intervalId = setInterval(tick, updateInterval);
    }, msToNextBoundary);

    return () => {
      clearTimeout(initialTimeout);
      if (intervalId) {
        clearInterval(intervalId);
      }
    };
  }, [updateInterval, use24Hour, zone]);

  return time;
}
