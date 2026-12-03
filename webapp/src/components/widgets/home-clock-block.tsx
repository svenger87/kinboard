"use client";

import type { ReactNode } from "react";
import { motion } from "framer-motion";
import { useTranslations } from "next-intl";
import { ClockProvider, ClockTime } from "@/components/widgets/clock";
import { DateAndWeek } from "@/components/widgets/date-week";
import { Greeting } from "@/components/widgets/greeting";
import { FamilyMembers } from "@/components/widgets/family-members";
import { TodayStrip } from "@/components/widgets/today-strip";
import type { HomeLayout } from "@/hooks/use-home-layout";

interface HomeClockBlockProps {
  /** Home's compact/classic switch (per browser). */
  layout: HomeLayout;
  /** The family's "show seconds" clock setting. */
  showSeconds: boolean;
  /** The family's pinned note, stood to the left of the clock (classic Home only). */
  note?: ReactNode;
}

/**
 * How far the clock column steps to the right while a note is pinned
 * beside it — 110px, enough that the note's card and the clock's first
 * digit keep a clear gap (measured on the 1920x1200 panel: the card ends
 * around x=735 and the shifted clock's first digit starts around x=850).
 * Only where the note stands beside the clock, a landscape screen of lg
 * width and up; in portrait the note stands under the clock and nothing
 * steps. The `translate` property, not a transform: the clock's entrance
 * animation owns its transform, and the two compose.
 */
const NOTE_CLOCK_SHIFT = "landscape:lg:[translate:110px_0]";

/**
 * Where the pinned note stands: in portrait (and on narrow screens) in
 * the flow under the clock, members and today strip, centred, as wide
 * as a card may be; on a landscape screen of lg width and up out of the
 * flow, in the empty space to the left of the clock.
 */
const NOTE_SLOT =
  "pointer-events-none relative z-[2] mb-8 flex w-full max-w-[34rem] justify-center " +
  "landscape:lg:absolute landscape:lg:inset-y-0 landscape:lg:left-0 landscape:lg:mb-0 " +
  "landscape:lg:w-[min(38%,46rem)] landscape:lg:max-w-none landscape:lg:items-center landscape:lg:justify-start";

/**
 * The block at the top of the built-in Home: clock, date and week, greeting,
 * family members and today strip (RFC-022 §3.2).
 *
 * Each of the five is a widget of its own that renders given only its props,
 * so a designed Home can place them one by one. This is the arrangement Home
 * has always had, kept to the pixel: the spacing between them lives here, not
 * in the widgets.
 *
 * The classic arrangement also takes the family's pinned note as a prop.
 * On a landscape panel it stands in the empty space to the left of the
 * clock: the slot is absolutely positioned inside this section, out of
 * the flow — but the slot is as wide as the space the centred clock
 * leaves on its left, so the card's edge would land on the clock's
 * first digit. There the clock column therefore steps to the right
 * (NOTE_CLOCK_SHIFT), leaving a clear band of air between the note and
 * the clock; the clock sits off-centre on those days, which is the trade
 * the family asked for. A portrait screen has no such room — the space
 * beside its clock is narrower than a readable note — so there the note
 * stands under the block instead, centred, and the clock keeps its
 * centre. A day with no pinned note renders this block exactly as
 * before. The compact arrangement has no space beside its clock and
 * never receives the note.
 */
export function HomeClockBlock({ layout, showSeconds, note }: HomeClockBlockProps) {
  const t = useTranslations("dashboard");
  const compact = layout === "compact";
  // The step described above: only the classic arrangement ever receives
  // a note, and only a pinned one shifts the column.
  const clockShift = !compact && note ? NOTE_CLOCK_SHIFT : "";

  return (
    // Top Section - Clock.
    // `flex-1` used to let this block absorb all spare height, which is
    // right in portrait and wrong in landscape: on a 1920x1080 panel it
    // took 47% of the height (clock + five names + one event pill) and
    // pushed the second widget row off the bottom — scrollHeight 1754 vs
    // clientHeight 1080 (audit KB-01). Capping it at 38vh on short, wide
    // viewports keeps the hero dominant without letting it crowd out the
    // family information the dashboard exists to show. Portrait is
    // deliberately untouched: it already fits.
    <section
      className={`relative z-[1] flex items-center justify-center hero-block ${compact ? "flex-col portrait:md:grid portrait:md:grid-cols-2 portrait:md:gap-6 py-4" : "flex-1 flex-col"}`}
      aria-label={t("ariaClock")}
      // Where a festival's fireworks go up (RFC-020 §3.3): over the clock in here.
      data-festival-anchor="clock"
    >
      <div className={compact ? "min-w-0 text-center" : "contents"}>
        {/* One tick for the clock, the date and the greeting. */}
        <ClockProvider showSeconds={showSeconds}>
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.32, ease: "easeOut" }}
            role="timer"
            // NOT a live region. This value changes every 60s — every second when
            // seconds are shown — and `aria-live="polite"` made a screen reader
            // announce the time continuously, burying everything else on the page
            // (audit KB-24). The time stays available on demand via role="timer"
            // and the clock button's aria-label.
            aria-live="off"
            aria-atomic="true"
            className={`flex flex-col items-center justify-center ${clockShift}`}
          >
            <ClockTime size={compact ? "lg" : "xl"} showSeconds={showSeconds} />
            <DateAndWeek className="mt-4" />
            <Greeting className="mt-2" />
          </motion.div>
        </ClockProvider>
      </div>
      <div className={compact ? "min-w-0" : "contents"}>
        {/* The members stand in the clock's column, so they take the same
            step right while a note is pinned. */}
        <div className={compact ? "" : `mt-6 lg:mt-10 ${clockShift}`}>
          <FamilyMembers className={compact ? "flex-wrap" : ""} />
        </div>
        <div className="mt-4 mb-4 w-full lg:mb-6">
          <TodayStrip />
        </div>
      </div>
      {!compact && note ? (
        // The pinned note's slot (NOTE_SLOT): under the block in
        // portrait, beside the clock on a landscape panel. The column's
        // step right is a translate, so nothing reflows beside it. The
        // slot itself is click-through; only the card takes taps.
        <div className={NOTE_SLOT}>{note}</div>
      ) : null}
    </section>
  );
}
