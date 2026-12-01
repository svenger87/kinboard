"use client";

import { useState } from "react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { Moon, Sun } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useSetDisplayPolicy } from "@/hooks/use-device-display-policy";
import { formatClock, parseClock, type Bedtime } from "@/lib/creature-mood";
import {
  DAY_OFF_AFTER_CHOICES,
  NIGHT_MODES,
  displayPolicyFor,
  readStoredDisplayPolicy,
  type NightMode,
  type StoredDisplayPolicy,
} from "@/lib/desktop-display-policy";
import type { Device } from "@/types/database";

const ALWAYS_ON = "on";
const FAMILY_TIMES = "family";
const OWN_TIMES = "own";

const NIGHT_LABEL: Record<NightMode, "nightOff" | "nightClock" | "nightNormal"> = {
  off: "nightOff",
  clock: "nightClock",
  normal: "nightNormal",
};

/**
 * A wall screen's display rules under Settings -> Devices (RFC-025 §7.2):
 * "At night" (display off, the night clock, or as by day; the family's
 * bedtime or own times) and "During the day" (off after a while without
 * presence, only with a presence sensor; or always on). Shows what applies
 * now, defaults included; a change stores that one choice over the defaults
 * (lib/desktop-display-policy.ts). The desktop app on that screen does the
 * switching; a browser on it ignores them.
 */
export function DeviceDisplayPolicy({
  device,
  screensaverNight,
  bedtime,
}: {
  device: Device;
  screensaverNight: boolean | undefined;
  bedtime: Bedtime;
}) {
  const t = useTranslations("settings.devices");
  const save = useSetDisplayPolicy();
  const stored = readStoredDisplayPolicy(device.display_policy);
  const hasSensor = device.has_presence_sensor === true;
  const effective = displayPolicyFor({
    stored,
    screensaverNight,
    bedtime,
    timeZone: "UTC", // not shown here
    hasPresenceSensor: hasSensor,
  });
  const ownTimes = stored.from !== undefined && stored.to !== undefined;
  // What is typed into the time fields, until it is a whole time.
  const [draft, setDraft] = useState<{ from: string; to: string } | null>(null);

  const write = async (policy: StoredDisplayPolicy | null) => {
    try {
      await save.mutateAsync({ id: device.id, policy: policy && Object.keys(policy).length > 0 ? policy : null });
    } catch (err) {
      if (err instanceof Error && err.message === "pin_required") return;
      toast.error(t("displayFailed"));
    }
  };

  const change = (patch: Partial<StoredDisplayPolicy>, drop: (keyof StoredDisplayPolicy)[] = []) => {
    const next: StoredDisplayPolicy = { ...stored, ...patch };
    for (const key of drop) delete next[key];
    void write(next);
  };

  const setTimes = (from: string, to: string) => {
    setDraft({ from, to });
    if (parseClock(from) === null || parseClock(to) === null) return;
    if (from === stored.from && to === stored.to) return;
    change({ from, to });
  };

  const offAfterLabel = (seconds: number) =>
    seconds < 60 ? t("dayOffAfterSeconds", { seconds }) : t("dayOffAfterMinutes", { minutes: Math.round(seconds / 60) });
  const choices = [...DAY_OFF_AFTER_CHOICES] as number[];
  if (effective.dayOffAfter !== null && !choices.includes(effective.dayOffAfter)) {
    choices.push(effective.dayOffAfter);
    choices.sort((a, b) => a - b);
  }

  const shownFrom = draft?.from ?? effective.from;
  const shownTo = draft?.to ?? effective.to;

  return (
    <div className="flex flex-col gap-2 text-sm" data-testid="device-display-policy">
      <div className="flex flex-wrap items-center gap-2">
        <Moon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="text-xs text-muted-foreground">{t("nightLabel")}</span>
        <Select
          value={effective.night}
          onValueChange={(v) => change({ night: v as NightMode })}
          disabled={save.isPending}
        >
          <SelectTrigger className="h-8 w-auto gap-1.5 text-sm" aria-label={t("nightAria", { name: device.name })}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {NIGHT_MODES.map((mode) => (
              <SelectItem key={mode} value={mode}>
                {t(NIGHT_LABEL[mode])}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {effective.night !== "normal" && (
          <Select
            value={ownTimes ? OWN_TIMES : FAMILY_TIMES}
            onValueChange={(v) => {
              setDraft(null);
              if (v === FAMILY_TIMES) change({}, ["from", "to"]);
              else change({ from: formatClock(bedtime.sleep), to: formatClock(bedtime.wake) });
            }}
            disabled={save.isPending}
          >
            <SelectTrigger className="h-8 w-auto gap-1.5 text-sm" aria-label={t("nightTimesAria", { name: device.name })}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={FAMILY_TIMES}>
                {t("nightTimesFamily", { from: formatClock(bedtime.sleep), to: formatClock(bedtime.wake) })}
              </SelectItem>
              <SelectItem value={OWN_TIMES}>{t("nightTimesOwn")}</SelectItem>
            </SelectContent>
          </Select>
        )}
        {effective.night !== "normal" && ownTimes && (
          <span className="flex items-center gap-1">
            <Input
              type="time"
              className="h-8 w-[6.5rem]"
              aria-label={t("nightFromAria", { name: device.name })}
              value={shownFrom}
              onChange={(e) => setTimes(e.target.value, shownTo)}
              disabled={save.isPending}
            />
            <span aria-hidden="true">–</span>
            <Input
              type="time"
              className="h-8 w-[6.5rem]"
              aria-label={t("nightToAria", { name: device.name })}
              value={shownTo}
              onChange={(e) => setTimes(shownFrom, e.target.value)}
              disabled={save.isPending}
            />
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Sun className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="text-xs text-muted-foreground">{t("dayLabel")}</span>
        {hasSensor ? (
          <Select
            value={effective.dayOffAfter === null ? ALWAYS_ON : String(effective.dayOffAfter)}
            onValueChange={(v) => change({ dayOffAfter: v === ALWAYS_ON ? null : Number(v) })}
            disabled={save.isPending}
          >
            <SelectTrigger className="h-8 w-auto gap-1.5 text-sm" aria-label={t("dayAria", { name: device.name })}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {choices.map((s) => (
                <SelectItem key={s} value={String(s)}>
                  {offAfterLabel(s)}
                </SelectItem>
              ))}
              <SelectItem value={ALWAYS_ON}>{t("dayAlwaysOn")}</SelectItem>
            </SelectContent>
          </Select>
        ) : (
          <span className="text-muted-foreground">{t("dayNoSensor")}</span>
        )}
        {device.display_policy && (
          <Button
            variant="link"
            size="sm"
            className="h-8 px-1 text-xs"
            onClick={() => {
              setDraft(null);
              void write(null);
            }}
            disabled={save.isPending}
          >
            {t("displayDefaults")}
          </Button>
        )}
      </div>
    </div>
  );
}
