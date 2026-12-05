"use client";

import { useState, useEffect } from "react";
import { useFamilyDisplayZone } from "@/hooks/use-family-time";
import { familyToday, msUntilFamilyMidnight } from "@/lib/family-wall-time";

/**
 * The family's today: the start of its current day as a wall time
 * (lib/family-wall-time.ts) in ms, and a re-render of the consumer when that
 * day changes -- at the family's next midnight, and on tab/device wake
 * (`visibilitychange`/`focus`), since a sleeping kiosk or phone won't
 * reliably fire a midnight timer. The zone is useFamilyDisplayZone's: the
 * family's, else the server's; this device's only while that loads.
 *
 * The one source of "today" for Home, the screensaver, the nav badge and the
 * widgets (#700): a tablet in another zone shows the family's day. Read it
 * with local getters (`new Date(today)`, toLocalDateKey); to ask the database
 * for it, turn it back into an instant with fromFamilyWall.
 *
 * Use the returned value in the dependency list of any date-relative
 * computation (`daysUntil`, `isToday`, `isPast`, badge counts) so those values
 * recompute when the day rolls over instead of going stale until a manual
 * reload. The value only changes across midnight, so it won't cause churn.
 */
export function useToday(): number {
  const zone = useFamilyDisplayZone();
  const [day, setDay] = useState(() => familyToday(zone).getTime());

  useEffect(() => {
    let timeoutId: ReturnType<typeof setTimeout>;

    const sync = () => {
      const d = familyToday(zone).getTime();
      setDay((prev) => (prev !== d ? d : prev));
    };

    const schedule = () => {
      timeoutId = setTimeout(() => {
        sync();
        schedule();
      }, msUntilFamilyMidnight(zone));
    };

    // The zone arrives after the first render: today may have moved with it.
    sync();
    schedule();
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    return () => {
      clearTimeout(timeoutId);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("focus", sync);
    };
  }, [zone]);

  return day;
}
