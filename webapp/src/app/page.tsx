"use client";

import { Fragment } from "react";
import { useTranslations } from "next-intl";
import { HomeClockBlock } from "@/components/widgets/home-clock-block";
import { Weather } from "@/components/widgets/weather";
import { WeatherEffects } from "@/components/weather-effects";
import { CreaturesOnHome } from "@/components/creatures-on-home";
import { UpcomingEvents } from "@/components/widgets/upcoming-events";
import { ScheduleWidget } from "@/components/widgets/schedule-widget";
import { BirthdayWidget } from "@/components/widgets/birthday-widget";
import { HolidayWidget } from "@/components/widgets/holiday-widget";
import { VehiclesWidget } from "@/components/widgets/vehicles-widget";
import { StonksWidget } from "@/components/widgets/stonks-widget";
import { PhotosWidget } from "@/components/widgets/photos-widget";
import { PocketMoneyWidget, usePocketMoneyChildren } from "@/components/widgets/pocket-money-widget";
import { CreaturesWidget } from "@/components/widgets/creatures-widget";
import { TimerWidget } from "@/components/widgets/timer-widget";
import { CountdownWidget } from "@/components/widgets/countdown-widget";
import { MediaPlayerWidget } from "@/components/widgets/media-player-widget";
import { MessagesWidget } from "@/components/widgets/messages-widget";
import { PinnedNoteCard } from "@/components/pinned-note-card";
import { pinnedWallNote } from "@/lib/note";
import { MessageTakeover } from "@/components/message-takeover";
import { NotesWidget } from "@/components/widgets/notes-widget";
import { TasksWidget } from "@/components/widgets/tasks-widget";
import { ShoppingWidget } from "@/components/widgets/shopping-widget";
import { WasteCollectionWidget } from "@/components/widgets/waste-collection-widget";
import { MealPlanWidget } from "@/components/widgets/meal-plan-widget";
import { WeekOverviewWidget } from "@/components/widgets/week-overview-widget";
import { FloatingLightsFab } from "@/components/floating-lights-fab";
import { AttentionWidget } from "@/components/widgets/attention-widget";
import { NotificationArrivalBanner } from "@/components/notifications/arrival-banner";
import { NotificationsWidget } from "@/components/widgets/notifications-widget";
import { GettingStartedChecklist } from "@/components/getting-started-checklist";
import { ConnectivityBanner } from "@/components/connectivity-banner";
import { ShoppingInstallPrompt } from "@/components/shopping-install-prompt";
import {
  useKeyboardShortcuts,
  useSwipeNavigation,
  useThemeSettings,
  useSetting,
  usePeople,
  useSchedules,
  useNotes,
} from "@/hooks";
import { timetabledChildren } from "@/lib/timetabled-children";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { useHomeLayout } from "@/hooks/use-home-layout";
import { useIsPluginEnabled } from "@/hooks/use-enabled-plugins";
import { useStartRedirect } from "@/hooks/use-device-owner";
import { mergeWidgetOrder, useWidgetOrder } from "@/hooks/use-widget-order";
import type { WidgetKey } from "@/hooks/use-widget-order";
import {
  DEFAULT_SCHEDULE_WIDGET_SETTINGS,
  type ScheduleWidgetSettings,
  DEFAULT_POCKET_MONEY_WIDGET_SETTINGS,
  type PocketMoneyWidgetSettings,
} from "@/types/widgets";
import { DEFAULT_WIDGET_VISIBILITY, DEFAULT_WIDGET_ORDER, migrateLegacyWidgetVisibility } from "@/types/widgets";
import type { WidgetVisibility } from "@/types/widgets";
import { HomeWithLayout, useHomeLayoutsOn } from "@/components/layouts/designed-home";

/** A screen with a designed Home draws it (RFC-022); every other screen gets today's Home below, unchanged. */
export default function DashboardPage() {
  return useHomeLayoutsOn() ? <HomeWithLayout builtIn={<BuiltInHome />} /> : <BuiltInHome />;
}

function BuiltInHome() {
  const t = useTranslations("dashboard");
  // Load theme settings from Supabase (applies theme CSS class, clock settings)
  const { showSeconds } = useThemeSettings();
  const [homeLayout] = useHomeLayout();
  const [savedWidgetOrder] = useWidgetOrder();

  // Load widget visibility settings
  const { data: widgets } = useSetting<WidgetVisibility>(
    "widget_visibility",
    DEFAULT_WIDGET_VISIBILITY
  );
  // Merge the stored blob over the defaults rather than trusting it as-is.
  // `useSetting` only falls back to `DEFAULT_WIDGET_VISIBILITY` when a family
  // has *no* widget_visibility row at all — any family that has ever saved
  // one has a blob shaped like the widget list on the day they saved it, with
  // no key for anything added since. Read verbatim, a widget added after that
  // save reads as `undefined` (falsy) forever, no matter what its default
  // says, which defeats defaulting a new widget on. A key the blob has never
  // heard of takes its default here; a widget someone deliberately switched
  // off (an explicit `false`) survives the merge unchanged. General fix —
  // every widget added from here on hits this the same way.
  const w = widgets
    ? { ...DEFAULT_WIDGET_VISIBILITY, ...migrateLegacyWidgetVisibility(widgets) }
    : DEFAULT_WIDGET_VISIBILITY;

  // One Stundenplan card per child, from discussion #264: a family with two
  // kids wants both timetables on the wall at once rather than switching
  // between them. Off by default — the single card with its switcher is
  // still the right shape for one child, and for a wall that is already full.
  //
  // Deliberately its own settings row rather than another key in
  // `widget_visibility`: every key in that blob is treated as a widget, and
  // Settings → Widgets counts the true ones against `WIDGET_CONFIGS.length`
  // for its "7 von 17" subtitle. A non-widget boolean in there makes that
  // number quietly wrong.
  const { data: scheduleWidget } = useSetting<ScheduleWidgetSettings>(
    SETTINGS_KEYS.scheduleWidget,
    DEFAULT_SCHEDULE_WIDGET_SETTINGS,
  );
  const perChild = scheduleWidget?.perChild ?? DEFAULT_SCHEDULE_WIDGET_SETTINGS.perChild;

  // Both already cached for the dashboard's other widgets: `useSchedules()`
  // with no argument is the whole family's rows in one query, the same one
  // the nav visibility check reads.
  const { data: people } = usePeople();
  const { data: schedules } = useSchedules();
  const perChildCards =
    w.schedule && perChild ? timetabledChildren(people, schedules) : [];

  // One pocket-money card per child when the widget's layout is "perChild"
  // (Settings -> Widgets -> Pocket Money), like the schedule's above; with
  // one child there is nothing to split and the widget renders as usual.
  const { data: pocketMoneyWidgetSettings } = useSetting<PocketMoneyWidgetSettings>(
    SETTINGS_KEYS.pocketMoneyWidget,
    DEFAULT_POCKET_MONEY_WIDGET_SETTINGS,
  );
  const pocketMoneyChildren = usePocketMoneyChildren();
  const pmPluginEnabled = useIsPluginEnabled("pocket-money");

  // The pinned note, read here as well as in its card: the clock block
  // steps its column aside only while a note is really pinned, so the
  // block is handed the card only then — a React element would read as
  // "a note" even on the days the card itself renders nothing, and the
  // clock would sit off-centre on every day, pinned or not. The pick is
  // the wall pick (pinnedWallNote): the most recently updated pinned
  // note, typed or drawn.
  const { data: wallNotes } = useNotes();
  const notesPluginEnabled = useIsPluginEnabled("notes", true);
  const hasPinnedNote = notesPluginEnabled && pinnedWallNote(wallNotes) !== null;
  const pmPerChild =
    w.pocketMoney &&
    pmPluginEnabled &&
    (pocketMoneyWidgetSettings?.displayMode ?? DEFAULT_POCKET_MONEY_WIDGET_SETTINGS.displayMode) === "perChild" &&
    pocketMoneyChildren.length > 1
      ? pocketMoneyChildren
      : [];
  const widgetCards: Record<WidgetKey, React.ReactNode> = {
    weather: <Weather />,
    upcomingEvents: <UpcomingEvents maxEvents={3} />,
    schedule: perChildCards.length > 0
      ? perChildCards.map((child) => <ScheduleWidget key={child.id} personId={child.id} />)
      : <ScheduleWidget />,
    birthday: <BirthdayWidget maxItems={3} />,
    holidays: <HolidayWidget maxItems={3} />,
    weekOverview: <WeekOverviewWidget className="sm:col-span-2" />,
    mealPlan: <MealPlanWidget />,
    wasteCollection: <WasteCollectionWidget maxItems={3} />,
    // A festival's dressing can single out the Tasks card: St Nicholas's boot stands on it (RFC-020 §3.3).
    tasks: <TasksWidget maxItems={4} className="festival-tasks" />,
    shopping: <ShoppingWidget maxItems={4} />,
    notes: <NotesWidget maxItems={3} />,
    vehicles: <VehiclesWidget />,
    stonks: <StonksWidget />,
    pocketMoney: pmPerChild.length > 0
      ? pmPerChild.map((c) => <PocketMoneyWidget key={c.personId} personId={c.personId} />)
      : <PocketMoneyWidget />,
    creatures: <CreaturesWidget />,
    photos: <PhotosWidget />,
    timers: <TimerWidget />,
    media: <MediaPlayerWidget />,
    messages: <MessagesWidget />,
    countdown: <CountdownWidget />,
    notifications: <NotificationsWidget />,
  };
  const widgetKeys = mergeWidgetOrder(DEFAULT_WIDGET_ORDER, savedWidgetOrder);

  // Enable keyboard shortcuts for navigation
  useKeyboardShortcuts();

  // Enable swipe navigation on touch devices
  useSwipeNavigation();

  // A child's own device opens on their Rewards page (RFC-017 §8.2): only
  // when the app was opened here, never when Home was tapped. Holds the first
  // paint on such a device until it knows where it is going.
  const start = useStartRedirect();
  if (start === "wait") {
    return <main id="main-content" className="min-h-page" aria-busy="true" data-testid="dashboard-start-wait" />;
  }

  return (
    // No `min-h-page` here: the inner container already sets
    // `calc(100vh - var(--nav-spacing))`, and PageShell adds the nav height back
    // as padding. Stacking all three made every page exactly one nav-height
    // taller than its viewport, so pages that fit still scrolled (audit KB-21).
    <main id="main-content" className="relative overflow-hidden hide-status-bar">
      <div className="page-gradient pointer-events-none fixed inset-0 z-0" />
      <WeatherEffects />
      <CreaturesOnHome />
      {/* `has-fab` reserves a corner's worth of space at the end of the column
          so the floating lights button stops sitting on top of the last
          widget's content (audit KB-04). */}
      <div
        className="has-fab home-column relative z-10 flex flex-col p-4 md:p-6 lg:p-8 safe-area-inset"
        style={{ minHeight: "calc(100vh - var(--nav-spacing) - var(--safe-top))" }}
      >
        <h1 className="sr-only">{t("ariaWidgets")}</h1>
        <ConnectivityBanner />
        {/* A notification that just arrived for this wall screen (RFC-026 §5.1); nothing elsewhere. */}
        <div className="empty:hidden mb-4"><NotificationArrivalBanner /></div>
        <GettingStartedChecklist />
        <ShoppingInstallPrompt />
        {/* The family's pinned handwritten note: on the classic Home it
            stands in the header, in the empty space to the left of the
            clock, handed to the clock block as a prop; the compact Home
            has no such space, so there it keeps a card of its own under
            the clock block. The card is handed over only while a note
            is really pinned, so it costs no space — and the clock keeps
            its centre — on a quiet day. Gated on the pin rather than on
            a widget-visibility flag — the pin is the family's "put this
            on the wall" switch, set on the Notes page itself. */}
        <HomeClockBlock
          layout={homeLayout}
          showSeconds={showSeconds}
          note={homeLayout === "compact" || !hasPinnedNote ? undefined : <PinnedNoteCard placement="header" />}
        />
        {homeLayout === "compact" && <PinnedNoteCard placement="card" />}

        {/* Widget grid — 2 columns on a portrait kiosk, up to 6 on a wide one.
            `max-w-7xl` capped this at 1280px regardless of panel size: on a
            2560px kiosk that left 640px of dead margin per side while the cards
            inside were narrow enough to wrap "16° / 12°" (audit KB-02). A
            reading-measure cap belongs on prose, not a dashboard.

            `[&>*]:h-full` used to stretch every card to its row's height so
            neighbours matched. That is what turned a short card next to a tall
            one into a visible hole — most obviously the unconfigured Stundenplan
            widget, which left a ~500x230px void beside it (KB-06). Cards now
            take their natural height, `auto-rows-min` sizes rows to content and
            `items-start` keeps them top-aligned, so the grid packs instead.

            Width is `w-full max-w-[2200px]`, not `w-[min(96vw,2200px)]`. The
            viewport unit measured the window while this grid sits inside a
            wrapper that already has `p-4`, so it asked for 96vw against a
            content box of `100vw - 32px`. Anything narrower than 800px made
            96vw the larger of the two, `mx-auto` cannot centre a child wider
            than its container, and the grid pinned left and ran under the
            right-hand padding — every card flush to the screen edge and clipped
            by main's `overflow-hidden`. Measured at 390px: cards sat 16px from
            the left and 0px from the right. It fits on a wide panel, which is
            why only phones showed it. `w-full` inherits the padding the wrapper
            already applies, and the 2200px cap it was given for a big kiosk is
            unchanged. */}
        {/* Above the grid, not inside it, and gated on the same visibility flag
            as the widget: a screen with messages switched off is not one of
            the screens being talked to (RFC-005 §6). */}
        {w.messages && <MessageTakeover />}

        <section className="festival-grid relative z-[1] mt-auto grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 portrait:lg:grid-cols-2 2xl:grid-cols-5 min-[2000px]:grid-cols-6 auto-rows-min items-start gap-4 md:gap-6 w-full max-w-[2200px] mx-auto" aria-label={t("ariaWidgets")}>
          <FloatingLightsFab />
          {/* First, and across the whole width: this is what the family has to
              act on, and it renders nothing at all when there is nothing — so
              it costs no space on a quiet day and cannot become wallpaper.
              Deliberately not behind a visibility toggle: individual hints are
              switched off from themselves, which is the finer control. */}
          <AttentionWidget />
          {widgetKeys.filter((key) => w[key]).map((key) => <Fragment key={key}>{widgetCards[key]}</Fragment>)}
        </section>
      </div>
    </main>
  );
}
