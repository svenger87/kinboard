"use client";

import { motion } from "framer-motion";
import { Monitor, Clock, Radar, Power, ImageIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Slider } from "@/components/ui/slider";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useScreensaverSettings, useUpdateScreensaverSettings } from "@/hooks/use-screensaver-settings";
import { useFamilyStore } from "@/stores/family-store";
import { usePresence } from "@/hooks/use-presence";
import { PageHeader } from "@/components/page-header";
import {
  SCREENSAVER_LIST_COUNTS,
  screensaverListCount,
  SCREENSAVER_OVERLAY_OPACITY_MAX,
  SCREENSAVER_OVERLAY_OPACITY_MIN,
  SCREENSAVER_OVERLAY_OPACITY_STEP,
  SCREENSAVER_PANEL_COLORS,
  SCREENSAVER_PANEL_RGB,
  screensaverOverlayOpacity,
  screensaverPanelColor,
  screensaverPanelTextColor,
  type ScreensaverPanelColor,
  type ScreensaverPanelTextColor,
} from "@/types/screensaver";
import { useState } from "react";
import Link from "next/link";
import { useCreatureBedtime } from "@/hooks/use-creature-mood";
import { formatClock } from "@/lib/creature-mood";
import { TRIVIA_BANK_LANGUAGES, parseTriviaLanguageSetting } from "@/lib/trivia/banks";
import { localeEntry } from "@/i18n/locales";
import { ScreensaverLayoutNote } from "@/components/layouts/screensaver-layout-note";
import { SCREENSAVER_PREVIEW_EVENT } from "@/lib/screensaver-gate";

// Numeric values; labels resolved per-locale via t() at render
const SCREENSAVER_TIMEOUTS = [
  { value: "60", labelKey: "minutes1" },
  { value: "120", labelKey: "minutes2" },
  { value: "300", labelKey: "minutes5" },
  { value: "600", labelKey: "minutes10" },
  { value: "0", labelKey: "timeoutOff" },
] as const;

const PHOTO_ROTATION_INTERVALS = [
  { value: "10", labelKey: "seconds10" },
  { value: "15", labelKey: "seconds15" },
  { value: "30", labelKey: "seconds30" },
  { value: "60", labelKey: "seconds60" },
  { value: "120", labelKey: "seconds120" },
  { value: "300", labelKey: "seconds300" },
] as const;

const PRESENCE_TIMEOUTS = [
  { value: "10", labelKey: "seconds10" },
  { value: "30", labelKey: "seconds30" },
  { value: "60", labelKey: "seconds60" },
  { value: "120", labelKey: "seconds120" },
  { value: "300", labelKey: "seconds300" },
] as const;

export default function ScreensaverSettingsPage() {
  const t = useTranslations("settings.screensaver");
  const { device } = useFamilyStore();
  const { settings, isLoading, screensaverTimeout, presenceTimeout, presenceControlMode, photoRotationInterval } = useScreensaverSettings();
  const updateSettings = useUpdateScreensaverSettings();
  const presence = usePresence();
  const bedtime = useCreatureBedtime();

  const hasPresenceSensor = device?.has_presence_sensor ?? false;

  const handleTimeoutChange = (value: string) => {
    updateSettings.mutate({
      key: "screensaver",
      value: { ...settings, screensaverTimeout: parseInt(value, 10) },
    });
  };

  const handlePresenceTimeoutChange = (value: string) => {
    updateSettings.mutate({
      key: "screensaver",
      value: { ...settings, presenceTimeout: parseInt(value, 10) },
    });
  };

  const handlePhotoIntervalChange = (value: string) => {
    updateSettings.mutate({
      key: "screensaver",
      value: { ...settings, photoRotationInterval: parseInt(value, 10) },
    });
  };

  const handleControlModeChange = (value: string) => {
    updateSettings.mutate({
      key: "screensaver",
      value: { ...settings, presenceControlMode: value as "screensaver" | "display_power" },
    });
  };

  const updateDisplayOption = (field: "showNews" | "largeDetails" | "showBirthdays" | "showNextEvent" | "night" | "showForecast" | "showLessons" | "showTrivia" | "showPhotoInfo" | "weatherEffects", value: boolean) => {
    updateSettings.mutate({ key: "screensaver", value: { ...settings, [field]: value } });
  };

  const updateListCount = (field: "eventCount" | "birthdayCount", value: string) => {
    updateSettings.mutate({ key: "screensaver", value: { ...settings, [field]: parseInt(value, 10) } });
  };

  const showBirthdays = settings.showBirthdays ?? true;

  const overlayOpacity = screensaverOverlayOpacity(settings.overlayOpacity);
  // The slider's position while it is being dragged; the stored value
  // only changes when the drag commits.
  const [opacityDraft, setOpacityDraft] = useState<number | null>(null);

  const handleOverlayOpacityChange = (value: number) => {
    updateSettings.mutate({
      key: "screensaver",
      value: { ...settings, overlayOpacity: value },
    });
  };

  // The panels' colour, and the writing colour in force: the stored
  // writing colour when the family picked one, the one derived from the
  // panel colour otherwise.
  const panelColor = screensaverPanelColor(settings.panelColor);
  const panelTextColor = screensaverPanelTextColor(settings.panelTextColor, panelColor);

  // The trivia questions' language: "auto" or a bank's code, stored as
  // picked — lib/trivia/banks.ts reads it back strictly, so a stored
  // code whose bank is gone falls back to auto rather than stranding
  // the family. The choices come from the bank registry, so a new bank
  // appears here the day it lands.
  const handleTriviaLanguageChange = (value: string) => {
    updateSettings.mutate({
      key: "screensaver",
      value: { ...settings, triviaLanguage: value },
    });
  };

  const handlePanelColorChange = (value: ScreensaverPanelColor) => {
    updateSettings.mutate({
      key: "screensaver",
      value: { ...settings, panelColor: value },
    });
  };

  const handlePanelTextColorChange = (value: ScreensaverPanelTextColor) => {
    updateSettings.mutate({
      key: "screensaver",
      value: { ...settings, panelTextColor: value },
    });
  };

  if (isLoading) {
    return (
      <main id="main-content" className="min-h-page p-4 md:p-8 md:pt-20 relative safe-area-inset">
        <div className="relative z-10 max-w-2xl mx-auto flex flex-col gap-6">
          <Skeleton className="h-12 w-48" />
          <Skeleton className="h-32 w-full rounded-xl" />
          <Skeleton className="h-48 w-full rounded-xl" />
        </div>
      </main>
    );
  }

  return (
    <main id="main-content" className="min-h-page p-4 md:p-8 md:pt-20 relative safe-area-inset">
      <div className="relative z-10 max-w-2xl mx-auto">
        <PageHeader
          icon={Monitor}
          title={t("title")}
          subtitle={t("subtitle")}
          className="mb-8"
        />

        <ScreensaverLayoutNote />

        <Card className="mb-6 space-y-4 p-4">
          <div className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="screensaver-news">{t("showNewsLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("showNewsDescription")}</p>
            </div>
            <Switch id="screensaver-news" checked={settings.showNews ?? true} onCheckedChange={(value) => updateDisplayOption("showNews", value)} disabled={updateSettings.isPending} />
          </div>
          <div className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="screensaver-large">{t("largeDetailsLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("largeDetailsDescription")}</p>
            </div>
            <Switch id="screensaver-large" checked={settings.largeDetails ?? false} onCheckedChange={(value) => updateDisplayOption("largeDetails", value)} disabled={updateSettings.isPending} />
          </div>
          <div id="forecast" data-setting="forecast" className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="screensaver-forecast">{t("showForecastLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("showForecastDescription")}</p>
            </div>
            <Switch id="screensaver-forecast" checked={settings.showForecast ?? false} onCheckedChange={(value) => updateDisplayOption("showForecast", value)} disabled={updateSettings.isPending} />
          </div>
          <div id="lessons" data-setting="lessons" className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="screensaver-lessons">{t("showLessonsLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("showLessonsDescription")}</p>
            </div>
            <Switch id="screensaver-lessons" checked={settings.showLessons ?? false} onCheckedChange={(value) => updateDisplayOption("showLessons", value)} disabled={updateSettings.isPending} />
          </div>
          <div id="trivia" data-setting="trivia" className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="screensaver-trivia">{t("showTriviaLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("showTriviaDescription")}</p>
            </div>
            <Switch id="screensaver-trivia" checked={settings.showTrivia ?? false} onCheckedChange={(value) => updateDisplayOption("showTrivia", value)} disabled={updateSettings.isPending} />
          </div>
          <div id="trivia-language" data-setting="trivia-language" className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="screensaver-trivia-language">{t("triviaLanguageLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("triviaLanguageDescription")}</p>
            </div>
            <Select
              value={parseTriviaLanguageSetting(settings.triviaLanguage)}
              onValueChange={handleTriviaLanguageChange}
              disabled={updateSettings.isPending}
            >
              <SelectTrigger id="screensaver-trivia-language" className="w-44" data-testid="screensaver-trivia-language">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">{t("triviaLanguageAuto")}</SelectItem>
                {TRIVIA_BANK_LANGUAGES.map((code) => (
                  <SelectItem key={code} value={code}>{localeEntry(code)?.native ?? code}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div id="weather-effects" data-setting="weather-effects" className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="screensaver-weather-effects">{t("weatherEffectsLabel")}</Label>
              <p className="text-xs text-muted-foreground">
                {t.rich("weatherEffectsDescription", {
                  link: (chunks) => <Link href="/settings/weather#effects" className="underline underline-offset-2">{chunks}</Link>,
                })}
              </p>
            </div>
            <Switch id="screensaver-weather-effects" checked={settings.weatherEffects ?? false} onCheckedChange={(value) => updateDisplayOption("weatherEffects", value)} disabled={updateSettings.isPending} />
          </div>
          <div id="photo-info" data-setting="photo-info" className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="screensaver-photo-info">{t("showPhotoInfoLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("showPhotoInfoDescription")}</p>
            </div>
            <Switch id="screensaver-photo-info" checked={settings.showPhotoInfo ?? true} onCheckedChange={(value) => updateDisplayOption("showPhotoInfo", value)} disabled={updateSettings.isPending} />
          </div>
          <div id="lists" data-setting="lists" className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="screensaver-event-count">{t("eventCountLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("eventCountDescription")}</p>
            </div>
            <Select
              value={String(screensaverListCount(settings.eventCount, 4))}
              onValueChange={(value) => updateListCount("eventCount", value)}
              disabled={updateSettings.isPending}
            >
              <SelectTrigger id="screensaver-event-count" className="w-20" data-testid="screensaver-event-count">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SCREENSAVER_LIST_COUNTS.map((n) => (
                  <SelectItem key={n} value={String(n)}>{n}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div id="night" data-setting="night" className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="screensaver-night">{t("nightLabel")}</Label>
              <p className="text-xs text-muted-foreground">
                {t.rich("nightDescription", {
                  sleep: formatClock(bedtime.sleep),
                  wake: formatClock(bedtime.wake),
                  link: (chunks) => <Link href="/settings/creatures#home" className="underline underline-offset-2">{chunks}</Link>,
                })}
              </p>
            </div>
            <Switch id="screensaver-night" checked={settings.night ?? false} onCheckedChange={(value) => updateDisplayOption("night", value)} disabled={updateSettings.isPending} />
          </div>
          <div className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="screensaver-next-event">{t("showNextEventLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("showNextEventDescription")}</p>
            </div>
            <Switch id="screensaver-next-event" checked={settings.showNextEvent ?? true} onCheckedChange={(value) => updateDisplayOption("showNextEvent", value)} disabled={updateSettings.isPending} />
          </div>
          <div className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="screensaver-birthdays">{t("showBirthdaysLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("showBirthdaysDescription")}</p>
            </div>
            <div className="flex items-center gap-3">
              {showBirthdays && (
                <Select
                  value={String(screensaverListCount(settings.birthdayCount, 3))}
                  onValueChange={(value) => updateListCount("birthdayCount", value)}
                  disabled={updateSettings.isPending}
                >
                  <SelectTrigger className="w-20" aria-label={t("birthdayCountLabel")} data-testid="screensaver-birthday-count">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SCREENSAVER_LIST_COUNTS.map((n) => (
                      <SelectItem key={n} value={String(n)}>{n}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              <Switch id="screensaver-birthdays" checked={showBirthdays} onCheckedChange={(value) => updateDisplayOption("showBirthdays", value)} disabled={updateSettings.isPending} />
            </div>
          </div>
          <div id="panel-opacity" data-setting="panel-opacity" className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <Label htmlFor="screensaver-panel-opacity">{t("panelOpacityLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("panelOpacityDescription")}</p>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <Slider
                id="screensaver-panel-opacity"
                // Uncontrolled with `key`:
                // a fully-controlled slider against server state freezes
                // the thumb mid-drag, before the commit can land.
                key={`panel-opacity-${overlayOpacity}`}
                defaultValue={[overlayOpacity]}
                min={SCREENSAVER_OVERLAY_OPACITY_MIN}
                max={SCREENSAVER_OVERLAY_OPACITY_MAX}
                step={SCREENSAVER_OVERLAY_OPACITY_STEP}
                className="w-36"
                onValueChange={([value]) => setOpacityDraft(value)}
                onValueCommit={([value]) => {
                  setOpacityDraft(null);
                  handleOverlayOpacityChange(value);
                }}
                disabled={updateSettings.isPending}
                aria-label={t("panelOpacityLabel")}
              />
              <span className="w-10 text-right text-sm tabular-nums">{opacityDraft ?? overlayOpacity}%</span>
            </div>
          </div>
          {/* Wraps, like the other rows with a wide control here: the five
              swatches are ~270px, more than a phone leaves beside the label,
              and the row pushed the page 4px wider than a 390px screen and
              74px wider than a 320px one. */}
          <div id="panel-color" data-setting="panel-color" className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <Label>{t("panelColorLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("panelColorDescription")}</p>
            </div>
            <div className="flex flex-wrap items-start gap-2" role="radiogroup" aria-label={t("panelColorLabel")}>
              {SCREENSAVER_PANEL_COLORS.map((color) => {
                const name = t(`panelColor.${color}`);
                const selected = panelColor === color;
                return (
                  <button
                    key={color}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={name}
                    title={name}
                    data-testid={`screensaver-panel-color-${color}`}
                    onClick={() => handlePanelColorChange(color)}
                    disabled={updateSettings.isPending}
                    className="flex w-12 flex-col items-center gap-1 disabled:opacity-50"
                  >
                    <span
                      aria-hidden="true"
                      className={`size-8 rounded-full border border-black/25 ${selected ? "ring-2 ring-primary ring-offset-2 ring-offset-background" : ""}`}
                      style={{ backgroundColor: `rgb(${SCREENSAVER_PANEL_RGB[color]})` }}
                    />
                    <span className={`text-[11px] leading-tight ${selected ? "font-medium" : "text-muted-foreground"}`}>{name}</span>
                  </button>
                );
              })}
            </div>
          </div>
          <div id="panel-text-color" data-setting="panel-text-color" className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <Label>{t("panelTextColorLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("panelTextColorDescription")}</p>
            </div>
            <div className="flex shrink-0 rounded-lg border p-0.5" role="group" aria-label={t("panelTextColorLabel")}>
              {(["white", "black"] as const).map((color) => {
                const selected = panelTextColor === color;
                return (
                  <button
                    key={color}
                    type="button"
                    aria-pressed={selected}
                    data-testid={`screensaver-panel-text-color-${color}`}
                    onClick={() => handlePanelTextColorChange(color)}
                    disabled={updateSettings.isPending}
                    className={`rounded-md px-3 py-1.5 text-sm disabled:opacity-50 ${selected ? "bg-primary font-medium text-primary-foreground" : "text-muted-foreground"}`}
                  >
                    {t(`panelTextColor.${color}`)}
                  </button>
                );
              })}
            </div>
          </div>
          <div id="preview" data-setting="preview" className="flex items-center justify-between gap-4">
            <div>
              <Label htmlFor="screensaver-preview">{t("previewLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("previewDescription")}</p>
            </div>
            <Button
              id="screensaver-preview"
              type="button"
              variant="outline"
              onClick={() => window.dispatchEvent(new Event(SCREENSAVER_PREVIEW_EVENT))}
            >
              {t("previewButton")}
            </Button>
          </div>
        </Card>

        {/* Inactivity Timeout */}
        <motion.div id="timeout" data-setting="timeout"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.1 }}
          className="mb-6"
        >
          <h2 className="text-sm font-medium text-muted-foreground mb-3 px-1">
            {t("timeoutHeading")}
          </h2>
          <Card className="p-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <Clock className="size-5 text-primary" />
                <div>
                  <Label className="font-medium">{t("timeoutLabel")}</Label>
                  <p className="text-xs text-muted-foreground">
                    {hasPresenceSensor
                      ? t("timeoutFallback")
                      : t("timeoutDescription")}
                  </p>
                </div>
              </div>
              <Select
                value={screensaverTimeout.toString()}
                onValueChange={handleTimeoutChange}
                disabled={updateSettings.isPending}
              >
                <SelectTrigger className="w-32">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SCREENSAVER_TIMEOUTS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {t(option.labelKey)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </Card>
        </motion.div>

        {/* Photo Rotation Interval */}
        <motion.div id="rotation" data-setting="rotation"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.15 }}
          className="mb-6"
        >
          <h2 className="text-sm font-medium text-muted-foreground mb-3 px-1">
            {t("rotationHeading")}
          </h2>
          <Card className="p-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <ImageIcon className="size-5 text-primary" />
                <div>
                  <Label className="font-medium">{t("rotationLabel")}</Label>
                  <p className="text-xs text-muted-foreground">
                    {t("rotationDescription")}
                  </p>
                </div>
              </div>
              <Select
                value={photoRotationInterval.toString()}
                onValueChange={handlePhotoIntervalChange}
                disabled={updateSettings.isPending}
              >
                <SelectTrigger className="w-32">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PHOTO_ROTATION_INTERVALS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {t(option.labelKey)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </Card>
        </motion.div>

        {/* Presence Sensor Section */}
        <motion.div id="presence" data-setting="presence"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.2 }}
        >
          <div className="flex items-center gap-2 mb-3 px-1">
            <h2 className="text-sm font-medium text-muted-foreground">
              {t("presenceHeading")}
            </h2>
            {hasPresenceSensor ? (
              <Badge variant="default" className="text-xs bg-success">{t("presenceEnabledBadge")}</Badge>
            ) : (
              <Badge variant="secondary" className="text-xs">{t("presenceUnavailableBadge")}</Badge>
            )}
          </div>

          <Card className={`p-4 ${!hasPresenceSensor ? "opacity-50" : ""}`}>
            {hasPresenceSensor ? (
              <div className="flex flex-col gap-4">
                {/* Status indicator */}
                <div className="flex items-center justify-between p-3 rounded-lg bg-muted/30">
                  <div className="flex items-center gap-3">
                    <div className={`size-3 rounded-full ${
                      presence.stale
                        ? "bg-warning"
                        : presence.detected
                        ? "bg-success animate-pulse"
                        : "bg-destructive"
                    }`} />
                    <span className="text-sm">
                      {presence.stale
                        ? t("presenceConnectionLost")
                        : presence.detected
                        ? t("presenceDetected")
                        : t("presenceNone")}
                    </span>
                  </div>
                  {presence.distance && !presence.stale && (
                    <span className="text-xs text-muted-foreground">
                      ~{presence.distance} cm
                    </span>
                  )}
                </div>

                {/* Control Mode.
                    "Display off" is deliberately not selectable. Switching a
                    panel's power means driving the compositor (Mutter's
                    PowerSaveMode over D-Bus, or DPMS) and a browser tab
                    simply cannot do that — the Wake Lock API keeps a screen
                    awake, it can't put one to sleep. The kiosk's own
                    presence-sensor service does the real DPMS work, on its
                    own timer, and never read this setting anyway. Rather
                    than leave a switch that quietly does nothing, the option
                    stays visible (families who picked it still see their
                    stored value) but is disabled and explained. */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <Radar className="size-5 text-primary" />
                    <div>
                      <Label className="font-medium">{t("presenceModeLabel")}</Label>
                      <p className="text-xs text-muted-foreground">
                        {t("presenceModeDescription")}
                      </p>
                    </div>
                  </div>
                  <Select
                    value={presenceControlMode}
                    onValueChange={handleControlModeChange}
                    disabled={updateSettings.isPending}
                  >
                    <SelectTrigger className="w-48">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="screensaver">
                        <div className="flex items-center gap-2">
                          <Monitor className="size-4" />
                          {t("presenceModeScreensaver")}
                        </div>
                      </SelectItem>
                      <SelectItem value="display_power" disabled>
                        <div className="flex items-center gap-2">
                          <Power className="size-4" />
                          {t("presenceModeDisplay")}
                        </div>
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <p className="text-xs text-muted-foreground -mt-2">
                  {t("presenceModeDisplayUnavailable")}
                </p>

                {/* Presence Timeout */}
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <Clock className="size-5 text-primary" />
                    <div>
                      <Label className="font-medium">{t("presenceTimeoutLabel")}</Label>
                      <p className="text-xs text-muted-foreground">
                        {t("presenceTimeoutDescription")}
                      </p>
                    </div>
                  </div>
                  <Select
                    value={presenceTimeout.toString()}
                    onValueChange={handlePresenceTimeoutChange}
                    disabled={updateSettings.isPending}
                  >
                    <SelectTrigger className="w-32">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {PRESENCE_TIMEOUTS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {t(option.labelKey)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            ) : (
              <div className="text-center py-6">
                <Radar className="size-10 mx-auto mb-3 text-muted-foreground" />
                <p className="text-sm text-muted-foreground mb-1">
                  {t("presenceUnavailableTitle")}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t.rich("presenceUnavailableHint", {
                    link: (chunks) => <span className="text-primary">{chunks}</span>,
                  })}
                </p>
              </div>
            )}
          </Card>
        </motion.div>

        {/* Info Section */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.3 }}
          className="mt-6"
        >
          <Card className="p-4">
            <h3 className="font-medium mb-2">{t("infoHeading")}</h3>
            <ul className="text-sm text-muted-foreground flex flex-col gap-1.5">
              <li className="flex items-start gap-2">
                <span className="text-primary">•</span>
                {t("info1")}
              </li>
              <li className="flex items-start gap-2">
                <span className="text-primary">•</span>
                {t("info2")}
              </li>
              <li className="flex items-start gap-2">
                <span className="text-primary">•</span>
                {t("info3")}
              </li>
              <li className="flex items-start gap-2">
                <span className="text-primary">•</span>
                {t("info4")}
              </li>
            </ul>
          </Card>
        </motion.div>
      </div>
    </main>
  );
}
