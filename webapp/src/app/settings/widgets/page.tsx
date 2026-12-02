"use client";

import { Reorder, useDragControls } from "framer-motion";
import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import {
  LayoutGrid,
  Cloud,
  Calendar,
  GraduationCap,
  Cake,
  CalendarDays,
  CalendarHeart,
  UtensilsCrossed,
  Trash2,
  StickyNote,
  CheckSquare,
  ShoppingCart,
  Car,
  TrendingUp,
  PiggyBank,
  PawPrint,
  Images,
  Timer,
  Music,
  MessageSquare,
  GripVertical,
  CalendarClock,
  Bell,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { PageHeader } from "@/components/page-header";
import { useSetting, useUpdateSetting, usePeople, useSchedules } from "@/hooks";
import { timetabledChildren } from "@/lib/timetabled-children";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { useKeyboardShortcuts, useSwipeNavigation } from "@/hooks";
import { DEFAULT_WIDGET_VISIBILITY, DEFAULT_SCHEDULE_WIDGET_SETTINGS, DEFAULT_POCKET_MONEY_WIDGET_SETTINGS } from "@/types/widgets";
import { useHomeLayout } from "@/hooks/use-home-layout";
import { UnlessHomeLayout } from "@/components/layouts/designed-home";
import type { WidgetVisibility, ScheduleWidgetSettings, PocketMoneyWidgetSettings } from "@/types/widgets";
import { useWidgetOrder, mergeWidgetOrder } from "@/hooks/use-widget-order";
import { TimerPresetsEditor } from "@/components/settings/timer-presets-editor";
import { HomeLayoutNote } from "@/components/layouts/home-layout-note";

interface WidgetConfig {
  key: keyof WidgetVisibility;
  labelKey: string;
  descriptionKey: string;
  previewKeys: readonly string[];
  icon: LucideIcon;
}

const WIDGET_CONFIGS: WidgetConfig[] = [
  { key: "weather", labelKey: "weatherLabel", descriptionKey: "weatherDescription", previewKeys: ["weatherPreview1", "weatherPreview2", "weatherPreview3"], icon: Cloud },
  { key: "upcomingEvents", labelKey: "upcomingLabel", descriptionKey: "upcomingDescription", previewKeys: ["upcomingPreview1", "upcomingPreview2", "upcomingPreview3"], icon: Calendar },
  { key: "schedule", labelKey: "scheduleLabel", descriptionKey: "scheduleDescription", previewKeys: ["schedulePreview1", "schedulePreview2", "schedulePreview3"], icon: GraduationCap },
  { key: "birthday", labelKey: "birthdayLabel", descriptionKey: "birthdayDescription", previewKeys: ["birthdayPreview1", "birthdayPreview2", "birthdayPreview3"], icon: Cake },
  { key: "holidays", labelKey: "holidaysLabel", descriptionKey: "holidaysDescription", previewKeys: ["holidaysPreview1", "holidaysPreview2"], icon: CalendarHeart },
  { key: "weekOverview", labelKey: "weekOverviewLabel", descriptionKey: "weekOverviewDescription", previewKeys: ["weekOverviewPreview1"], icon: CalendarDays },
  { key: "mealPlan", labelKey: "mealPlanLabel", descriptionKey: "mealPlanDescription", previewKeys: ["mealPlanPreview1", "mealPlanPreview2"], icon: UtensilsCrossed },
  { key: "wasteCollection", labelKey: "wasteLabel", descriptionKey: "wasteDescription", previewKeys: ["wastePreview1", "wastePreview2", "wastePreview3"], icon: Trash2 },
  { key: "tasks", labelKey: "tasksLabel", descriptionKey: "tasksDescription", previewKeys: ["tasksPreview1", "tasksPreview2", "tasksPreview3"], icon: CheckSquare },
  { key: "shopping", labelKey: "shoppingLabel", descriptionKey: "shoppingDescription", previewKeys: ["shoppingPreview1", "shoppingPreview2", "shoppingPreview3"], icon: ShoppingCart },
  { key: "notes", labelKey: "notesLabel", descriptionKey: "notesDescription", previewKeys: ["notesPreview1", "notesPreview2", "notesPreview3"], icon: StickyNote },
  { key: "vehicles", labelKey: "vehiclesLabel", descriptionKey: "vehiclesDescription", previewKeys: ["vehiclesPreview1", "vehiclesPreview2"], icon: Car },
  { key: "stonks", labelKey: "stonksLabel", descriptionKey: "stonksDescription", previewKeys: ["stonksPreview1", "stonksPreview2"], icon: TrendingUp },
  { key: "pocketMoney", labelKey: "pocketMoneyLabel", descriptionKey: "pocketMoneyDescription", previewKeys: ["pocketMoneyPreview1", "pocketMoneyPreview2"], icon: PiggyBank },
  { key: "creatures", labelKey: "creaturesLabel", descriptionKey: "creaturesDescription", previewKeys: ["creaturesPreview1", "creaturesPreview2"], icon: PawPrint },
  { key: "photos", labelKey: "photosLabel", descriptionKey: "photosDescription", previewKeys: ["photosPreview1", "photosPreview2"], icon: Images },
  { key: "timers", labelKey: "timersLabel", descriptionKey: "timersDescription", previewKeys: ["timersPreview1", "timersPreview2"], icon: Timer },
  { key: "media", labelKey: "mediaLabel", descriptionKey: "mediaDescription", previewKeys: ["mediaPreview1", "mediaPreview2"], icon: Music },
  { key: "messages", labelKey: "messagesLabel", descriptionKey: "messagesDescription", previewKeys: ["messagesPreview1", "messagesPreview2"], icon: MessageSquare },
  { key: "countdown", labelKey: "countdownLabel", descriptionKey: "countdownDescription", previewKeys: ["countdownPreview1"], icon: CalendarClock },
  { key: "notifications", labelKey: "notificationsLabel", descriptionKey: "notificationsDescription", previewKeys: ["notificationsPreview1"], icon: Bell },
];

export default function WidgetSettingsPage() {
  useKeyboardShortcuts();
  useSwipeNavigation();
  const t = useTranslations("settings.widgets");
  const [homeLayout, setHomeLayout] = useHomeLayout();
  const [savedOrder, saveOrder] = useWidgetOrder();
  const { data: taskDisplay } = useSetting<{ large: boolean }>(SETTINGS_KEYS.taskDisplay, { large: false });
  const updateTaskDisplay = useUpdateSetting<{ large: boolean }>();
  const orderedConfigs = mergeWidgetOrder(WIDGET_CONFIGS.map((widget) => widget.key), savedOrder)
    .map((key) => WIDGET_CONFIGS.find((widget) => widget.key === key)!);

  const { data: visibility, isLoading } = useSetting<WidgetVisibility>(
    "widget_visibility",
    DEFAULT_WIDGET_VISIBILITY
  );
  const updateSetting = useUpdateSetting<WidgetVisibility>();

  // ── Stundenplan: one card per child (discussion #264) ──
  // Its own settings row, not another key in `widget_visibility` — that blob
  // is one boolean per widget and `enabledCount` below counts it against
  // `WIDGET_CONFIGS.length`.
  const { data: scheduleWidget } = useSetting<ScheduleWidgetSettings>(
    SETTINGS_KEYS.scheduleWidget,
    DEFAULT_SCHEDULE_WIDGET_SETTINGS,
  );
  const updateScheduleWidget = useUpdateSetting<ScheduleWidgetSettings>();
  const perChild = scheduleWidget?.perChild ?? DEFAULT_SCHEDULE_WIDGET_SETTINGS.perChild;

  // The pocket-money widget's layout and its recent-activity list.
  const { data: pocketMoneyWidget } = useSetting<PocketMoneyWidgetSettings>(
    SETTINGS_KEYS.pocketMoneyWidget,
    DEFAULT_POCKET_MONEY_WIDGET_SETTINGS,
  );
  const updatePocketMoneyWidget = useUpdateSetting<PocketMoneyWidgetSettings>();
  const pmMode = pocketMoneyWidget?.displayMode ?? DEFAULT_POCKET_MONEY_WIDGET_SETTINGS.displayMode;
  const pmRecent =
    pocketMoneyWidget?.recentTransactions ?? DEFAULT_POCKET_MONEY_WIDGET_SETTINGS.recentTransactions;
  const setPm = (patch: Partial<PocketMoneyWidgetSettings>) =>
    updatePocketMoneyWidget.mutate({
      key: SETTINGS_KEYS.pocketMoneyWidget,
      value: { ...DEFAULT_POCKET_MONEY_WIDGET_SETTINGS, ...(pocketMoneyWidget ?? {}), ...patch },
    });

  // Named here so the switch can say who it will actually affect. A family
  // with no timetable built yet sees the hint instead — turning the option
  // on would otherwise look like it did nothing.
  const { data: people } = usePeople();
  const { data: schedules } = useSchedules();
  const affectedChildren = timetabledChildren(people, schedules);

  // Same merge as the dashboard's read (see page.tsx): `visibility` only
  // falls back to `DEFAULT_WIDGET_VISIBILITY` wholesale when there's no saved
  // row at all. A family that saved this settings page before a widget
  // existed has a blob with no key for it, so reading that key straight off
  // the blob is `undefined` regardless of the widget's real default — and,
  // for `toggleWidget`, toggling `!undefined` off does nothing observable
  // because it just writes `true` again. Merging defaults under the saved
  // blob fixes both: a key the blob has never heard of takes its default,
  // and an explicit `false` a family chose survives. General fix — every
  // widget added from here on hits this the same way.
  const merged: WidgetVisibility = { ...DEFAULT_WIDGET_VISIBILITY, ...(visibility ?? {}) };

  const toggleWidget = (key: keyof WidgetVisibility) => {
    updateSetting.mutate({
      key: "widget_visibility",
      value: { ...merged, [key]: !merged[key] },
    });
  };

  const enabledCount = Object.values(merged).filter(Boolean).length;

  return (
    <main id="main-content" className="min-h-page p-4 pt-16 md:p-8 md:pt-20 relative safe-area-inset">
      <div className="relative z-10 max-w-2xl mx-auto">
        <PageHeader
          iconSlot={
            <div className="p-2.5 rounded-xl bg-primary/10 shrink-0">
              <LayoutGrid className="size-6 text-primary" strokeWidth={1.5} />
            </div>
          }
          title={t("title")}
          subtitle={t("subtitleCount", { count: enabledCount, total: WIDGET_CONFIGS.length })}
          className="mb-2"
        />

        <p className="text-sm text-muted-foreground mb-6 px-1">
          {t("intro")}
        </p>

        <HomeLayoutNote />

        {/* A screen with a designed Home has no compact/classic Home to switch (RFC-022 §7.3). */}
        <UnlessHomeLayout>
        <Card id="compact-home" data-setting="compact-home" className="mb-6 p-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="font-medium">{t("compactHomeLabel")}</p>
              <p className="text-sm text-muted-foreground">{t("compactHomeDescription")}</p>
            </div>
            <Switch checked={homeLayout === "compact"} onCheckedChange={(checked) => setHomeLayout(checked ? "compact" : "classic")} aria-label={t("compactHomeLabel")} />
          </div>
        </Card>
        </UnlessHomeLayout>

        {/* Widget Cards */}
        <p className="mb-3 text-sm text-muted-foreground">{t("reorderHint")}</p>
        <Reorder.Group axis="y" values={orderedConfigs.map((widget) => widget.key)} onReorder={saveOrder} className="flex flex-col gap-3">
          {orderedConfigs.map((widget) => {
            const enabled = merged[widget.key];
            const Icon = widget.icon;
            const label = t(widget.labelKey);

            return (
              <WidgetReorderRow value={widget.key} key={widget.key} label={label}>
                <Card
                  className={`min-w-0 flex-1 p-4 transition-all duration-200 ${
                    enabled ? "" : "opacity-50"
                  }`}
                >
                  <div className="flex items-start gap-4">
                    {/* Icon */}
                    <div className={`p-2 rounded-lg shrink-0 ${
                      enabled ? "bg-primary/10" : "bg-muted/20"
                    }`}>
                      <Icon
                        className={`size-5 ${enabled ? "text-primary" : "text-muted-foreground"}`}
                        strokeWidth={1.5}
                      />
                    </div>

                    {/* Content */}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between mb-1">
                        <p className="font-medium">{label}</p>
                        <Switch
                          checked={enabled}
                          onCheckedChange={() => toggleWidget(widget.key)}
                          disabled={isLoading || updateSetting.isPending}
                          aria-label={t("toggleAria", { label, state: enabled ? t("toggleStateHide") : t("toggleStateShow") })}
                        />
                      </div>
                      <p className="text-sm text-muted-foreground mb-2">
                        {t(widget.descriptionKey)}
                      </p>

                      {/* Preview */}
                      <div className={`rounded-lg border border-border/40 bg-muted/40 px-3 py-2 transition-opacity ${
                        enabled ? "opacity-100" : "opacity-40"
                      }`}>
                        {widget.previewKeys.map((previewKey, i) => (
                          <p key={i} className="text-xs text-muted-foreground/80 truncate leading-relaxed">
                            {t(previewKey)}
                          </p>
                        ))}
                      </div>

                      {/* Sub-option, Stundenplan only: one card per child
                          instead of the single card with the manual switcher
                          (discussion #264). Nested under its widget because
                          it is meaningless while that widget is hidden. */}
                      {widget.key === "schedule" && (
                        <div className="mt-3 border-t border-border/40 pt-3">
                          <div className="flex items-center justify-between gap-3">
                            <p className="text-sm font-medium">{t("schedulePerChildLabel")}</p>
                            <Switch
                              checked={perChild}
                              onCheckedChange={() =>
                                updateScheduleWidget.mutate({
                                  key: SETTINGS_KEYS.scheduleWidget,
                                  value: { ...DEFAULT_SCHEDULE_WIDGET_SETTINGS, ...(scheduleWidget ?? {}), perChild: !perChild },
                                })
                              }
                              disabled={!enabled || isLoading || updateScheduleWidget.isPending}
                              aria-label={t("schedulePerChildToggleAria", {
                                state: perChild ? t("toggleStateHide") : t("toggleStateShow"),
                              })}
                            />
                          </div>
                          <p className="mt-1 text-sm text-muted-foreground">
                            {affectedChildren.length > 0
                              ? t("schedulePerChildNames", {
                                  names: affectedChildren.map((c) => c.name).join(", "),
                                })
                              : t("schedulePerChildNobody")}
                          </p>
                          <div className="mt-4 flex items-center justify-between gap-3 border-t border-border/40 pt-3">
                            <p className="text-sm font-medium">{t("scheduleEqualSizeLabel")}</p>
                            <Switch
                              checked={scheduleWidget?.equalSize ?? false}
                              onCheckedChange={(equalSize) => updateScheduleWidget.mutate({
                                key: SETTINGS_KEYS.scheduleWidget,
                                value: { ...DEFAULT_SCHEDULE_WIDGET_SETTINGS, ...(scheduleWidget ?? {}), equalSize },
                              })}
                              disabled={!enabled || updateScheduleWidget.isPending}
                              aria-label={t("scheduleEqualSizeLabel")}
                            />
                          </div>
                          <div className="mt-4 flex items-center justify-between gap-3 border-t border-border/40 pt-3">
                            <div>
                              <p className="text-sm font-medium">{t("scheduleTomorrowLabel")}</p>
                              <p className="text-xs text-muted-foreground">{t("scheduleTomorrowDescription")}</p>
                            </div>
                            <Switch
                              checked={(scheduleWidget?.tomorrowFrom ?? "off") !== "off"}
                              onCheckedChange={(checked) => updateScheduleWidget.mutate({
                                key: SETTINGS_KEYS.scheduleWidget,
                                value: { ...DEFAULT_SCHEDULE_WIDGET_SETTINGS, ...(scheduleWidget ?? {}), tomorrowFrom: checked ? "17:00" : "off" },
                              })}
                              disabled={!enabled || updateScheduleWidget.isPending}
                              aria-label={t("scheduleTomorrowLabel")}
                            />
                          </div>
                          {(scheduleWidget?.tomorrowFrom ?? "off") !== "off" && <input
                              type="time"
                              className="mt-2 w-28 rounded-md border border-border bg-background p-2 text-sm"
                              value={scheduleWidget?.tomorrowFrom ?? "17:00"}
                              onChange={(event) => updateScheduleWidget.mutate({
                                key: SETTINGS_KEYS.scheduleWidget,
                                value: { ...DEFAULT_SCHEDULE_WIDGET_SETTINGS, ...(scheduleWidget ?? {}), tomorrowFrom: event.target.value || "17:00" },
                              })}
                              disabled={!enabled || updateScheduleWidget.isPending}
                              aria-label={t("scheduleTomorrowLabel")}
                            />}
                        </div>
                      )}
                      {widget.key === "pocketMoney" && (
                        <div className="mt-3 border-t border-border/40 pt-3 space-y-4">
                          <div>
                            <p className="text-sm font-medium mb-2">{t("pocketMoneyDisplayLabel")}</p>
                            {/* Three long labels: full width, and they wrap on a
                                phone instead of pushing the page sideways. */}
                            <SegmentedControl
                              className="flex w-full h-auto"
                              value={pmMode}
                              onValueChange={(v) =>
                                setPm({ displayMode: v as PocketMoneyWidgetSettings["displayMode"] })
                              }
                            >
                              <SegmentedControlItem value="toggle" className="flex-1 min-w-0 whitespace-normal text-center leading-tight">{t("pocketMoneyModeToggle")}</SegmentedControlItem>
                              <SegmentedControlItem value="all" className="flex-1 min-w-0 whitespace-normal text-center leading-tight">{t("pocketMoneyModeAll")}</SegmentedControlItem>
                              <SegmentedControlItem value="perChild" className="flex-1 min-w-0 whitespace-normal text-center leading-tight">{t("pocketMoneyModePerChild")}</SegmentedControlItem>
                            </SegmentedControl>
                          </div>
                          <div>
                            <p className="text-sm font-medium mb-2">{t("pocketMoneyRecentLabel")}</p>
                            <SegmentedControl
                              value={String(pmRecent)}
                              onValueChange={(v) => setPm({ recentTransactions: Number(v) })}
                            >
                              <SegmentedControlItem value="0">{t("pocketMoneyRecentOff")}</SegmentedControlItem>
                              <SegmentedControlItem value="3">3</SegmentedControlItem>
                              <SegmentedControlItem value="5">5</SegmentedControlItem>
                              <SegmentedControlItem value="10">10</SegmentedControlItem>
                            </SegmentedControl>
                          </div>
                        </div>
                      )}
                      {widget.key === "timers" && <TimerPresetsEditor disabled={!enabled} />}
                      {widget.key === "tasks" && (
                        <div className="mt-3 flex items-center justify-between gap-3 border-t border-border/40 pt-3">
                          <p className="text-sm font-medium">{t("largeTasksLabel")}</p>
                          <Switch checked={taskDisplay?.large ?? false} onCheckedChange={(large) => updateTaskDisplay.mutate({ key: SETTINGS_KEYS.taskDisplay, value: { large } })} disabled={!enabled || updateTaskDisplay.isPending} aria-label={t("largeTasksLabel")} />
                        </div>
                      )}
                    </div>
                  </div>
                </Card>
              </WidgetReorderRow>
            );
          })}
        </Reorder.Group>
      </div>
    </main>
  );
}

function WidgetReorderRow({ value, label, children }: { value: string; label: string; children: ReactNode }) {
  const controls = useDragControls();
  const t = useTranslations("settings.widgets");
  return (
    <Reorder.Item value={value} dragListener={false} dragControls={controls} className="flex gap-2">
      <button type="button" onPointerDown={(event) => controls.start(event)} className="touch-none cursor-grab rounded-md px-1 text-muted-foreground active:cursor-grabbing" aria-label={t("dragToReorder", { label })}>
        <GripVertical className="size-5" />
      </button>
      {children}
    </Reorder.Item>
  );
}
