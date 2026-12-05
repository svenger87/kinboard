"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Cloud, CloudLightning, CloudRain, CloudSnow, Droplets, Moon, Sun } from "lucide-react";
import { useWeatherForecast, type WeatherData } from "@/hooks/use-weather";
import { useTimeFormat } from "@/hooks/use-time-format";
import { upcomingSlots } from "@/lib/weather-effects";

/**
 * The screensaver's weather, top right: the current temperature, and with
 * Settings -> Screensaver -> Forecast on (#282) the next forecast slots beside
 * it, each with its time, an icon, the temperature and the chance of rain, so
 * a child can tell from across the room whether today is a raincoat day.
 *
 * The strip's surface is the screensaver's shared panel fill
 * (.screensaver-panel — its colour and opacity are Settings ->
 * Screensaver -> Panel colour / Panel opacity) plus a hairline border:
 * the fill alone disappears on the black pillarbox beside a portrait
 * photo at any opacity, and the strip — wide, and anchored top right —
 * is the one screensaver block that regularly straddles that edge, so
 * without the border its card visibly ends mid-widget where the photo
 * does. The border keeps it one card on any backdrop; it and the
 * writing take the Panel text colour (.panel-fg* in globals.css), so a
 * light panel gets a dark hairline and dark writing.
 *
 * The slots are OpenWeatherMap's, three hours apart: the free forecast has no
 * hourly steps. They come from the Weather widget's own query (same cache,
 * no extra provider calls), and move on by themselves as each slot ends.
 */
export function screensaverWeatherIcon(condition: string, icon?: string) {
  const c = condition.toLowerCase();
  if (c.includes("thunder") || c.includes("gewitter")) return CloudLightning;
  if (c.includes("snow") || c.includes("schnee")) return CloudSnow;
  if (c.includes("rain") || c.includes("regen") || c.includes("drizzle") || c.includes("niesel")) return CloudRain;
  if (c.includes("clear") || c.includes("klar") || c.includes("sun") || c.includes("sonn")) {
    // OpenWeatherMap's icon codes end in "n" at night: a clear night is a moon, not a sun.
    return icon?.endsWith("n") ? Moon : Sun;
  }
  return Cloud;
}

/** How many slots: five (fifteen hours) where there is room, three on a narrow screen. */
const SLOTS = 5;
const SLOTS_NARROW = 3;
/** At or above this chance the rain figure stands out. */
const RAIN_STANDS_OUT = 50;

export function ScreensaverWeather({
  weather,
  showForecast,
  large,
}: {
  weather: WeatherData;
  showForecast: boolean;
  large: boolean;
}) {
  const t = useTranslations("components.screensaver");
  const { formatWallClock } = useTimeFormat();
  const { data: forecast } = useWeatherForecast({ enabled: showForecast });
  const now = useMinuteClock();
  const slots = showForecast ? upcomingSlots(forecast?.hourly, now).slice(0, SLOTS) : [];
  const NowIcon = screensaverWeatherIcon(weather.conditionMain ?? weather.condition, weather.conditionIcon);

  if (slots.length === 0) return <WeatherNowChip weather={weather} />;

  const icon = large ? "size-9" : "size-7";
  const temp = large ? "text-3xl" : "text-2xl";
  const small = large ? "text-base" : "text-xs";
  return (
    <div
      className="flex items-stretch gap-1 screensaver-panel border panel-fg-border rounded-xl px-2 py-2.5 gpu-blur"
      data-testid="screensaver-forecast"
      data-slots={slots.length}
    >
      <Column label={t("forecastNow")} labelClass={small} strong>
        {/* eslint-disable-next-line react-hooks/static-components -- screensaverWeatherIcon() hands back one of a fixed set of module-level icons, never a new component */}
        <NowIcon className={`${icon} panel-fg`} strokeWidth={1.75} />
        <span className={`font-sans font-light ${temp} panel-fg tabular-nums leading-none`}>{Math.round(weather.temp)}°</span>
        {/* The rain row stays level across the columns: "now" has no chance, only the slots do. */}
        <span className={`${small} invisible`} aria-hidden="true">0%</span>
      </Column>
      <div className="w-px self-stretch panel-fg-line mx-1" aria-hidden="true" />
      {slots.map((slot, i) => {
        const Icon = screensaverWeatherIcon(slot.conditionMain ?? slot.condition, slot.conditionIcon);
        const wet = slot.precipProbability >= RAIN_STANDS_OUT;
        return (
          <Column
            key={slot.at ?? slot.time}
            label={formatWallClock(slot.time)}
            labelClass={small}
            className={i >= SLOTS_NARROW ? "hidden md:flex" : undefined}
          >
            <Icon className={`${icon} panel-fg`} strokeWidth={1.75} />
            <span className={`font-sans font-light ${temp} panel-fg tabular-nums leading-none`}>{slot.temp}°</span>
            <span
              className={`flex items-center gap-0.5 tabular-nums ${small} ${wet ? "font-semibold panel-accent" : "panel-fg-55"}`}
              data-wet={wet ? "true" : undefined}
            >
              <Droplets className={large ? "size-3.5" : "size-3"} aria-hidden="true" />
              {slot.precipProbability}%
            </span>
          </Column>
        );
      })}
    </div>
  );
}

/**
 * The forecast strip for a layout box: the same columns as the built-in's,
 * every size in em of the font size around it (so the box's text size
 * applies), each column a fixed width, and as many slots as the caller says
 * fit (forecastSlotsFor). With no slot to show, the chip alone.
 */
export function ScaledForecast({ weather, slots: maxSlots, fill = false }: { weather: WeatherData; slots: number; fill?: boolean }) {
  const t = useTranslations("components.screensaver");
  const { formatWallClock } = useTimeFormat();
  const { data: forecast } = useWeatherForecast({ enabled: maxSlots > 0 });
  const now = useMinuteClock();
  const slots = maxSlots > 0 ? upcomingSlots(forecast?.hourly, now).slice(0, Math.min(maxSlots, SLOTS)) : [];
  const NowIcon = screensaverWeatherIcon(weather.conditionMain ?? weather.condition, weather.conditionIcon);

  if (slots.length === 0 && !fill) return <WeatherNowChip weather={weather} scaled />;

  // fill: the card is the whole box and the columns share its width, so its edges are the box's.
  return (
    <div
      className={`flex items-stretch gap-[0.25em] screensaver-panel border panel-fg-border rounded-[0.75em] px-[0.5em] py-[0.625em] gpu-blur${fill ? " size-full justify-between" : ""}`}
      data-slots={slots.length}
    >
      <ScaledColumn label={t("forecastNow")} strong fill={fill}>
        {/* eslint-disable-next-line react-hooks/static-components -- screensaverWeatherIcon() hands back one of a fixed set of module-level icons, never a new component */}
        <NowIcon className="size-[1.75em] panel-fg" strokeWidth={1.75} />
        <span className="font-sans font-light text-[1.5em] panel-fg tabular-nums leading-none">{Math.round(weather.temp)}°</span>
        <span className="text-[0.75em] leading-[1.25] invisible" aria-hidden="true">0%</span>
      </ScaledColumn>
      {slots.length > 0 && <div className="w-px self-stretch panel-fg-line mx-[0.25em]" aria-hidden="true" />}
      {slots.map((slot) => {
        const Icon = screensaverWeatherIcon(slot.conditionMain ?? slot.condition, slot.conditionIcon);
        const wet = slot.precipProbability >= RAIN_STANDS_OUT;
        return (
          <ScaledColumn key={slot.at ?? slot.time} label={formatWallClock(slot.time)} fill={fill}>
            <Icon className="size-[1.75em] panel-fg" strokeWidth={1.75} />
            <span className="font-sans font-light text-[1.5em] panel-fg tabular-nums leading-none">{slot.temp}°</span>
            <span
              className={`flex items-center gap-[0.125em] tabular-nums text-[0.75em] leading-[1.25] ${wet ? "font-semibold panel-accent" : "panel-fg-55"}`}
              data-wet={wet ? "true" : undefined}
            >
              <Droplets className="size-[1em]" aria-hidden="true" />
              {slot.precipProbability}%
            </span>
          </ScaledColumn>
        );
      })}
    </div>
  );
}

/** ScaledForecast's height, in em: label, icon, temperature, rain, the gaps between and the padding. */
export const SCALED_FORECAST_EM_HEIGHT = 0.9375 + 1.75 + 1.5 + 0.9375 + 3 * 0.375 + 2 * 0.625;

/**
 * How many slots ScaledForecast fits across `widthPx` at `fontPx`: padding
 * (1em), the "now" column and n slot columns (4.5em each), the gaps between
 * the n + 2 children (0.25em each) and the divider (1px and 0.5em margin).
 */
export function forecastSlotsFor(widthPx: number, fontPx: number): number {
  if (!(fontPx > 0)) return 0;
  const em = (widthPx - 1) / fontPx;
  const n = Math.floor((em - (1 + 4.5 + 0.25 + 0.5)) / (4.5 + 0.25));
  return Math.max(0, Math.min(SLOTS, n));
}

function ScaledColumn({ label, strong = false, fill = false, children }: { label: string; strong?: boolean; fill?: boolean; children: React.ReactNode }) {
  return (
    <div className={`flex shrink-0 flex-col items-center gap-[0.375em] px-[0.25em] ${fill ? "min-w-[4.5em] flex-1 justify-center" : "w-[4.5em]"}`}>
      <span className={`text-[0.75em] leading-[1.25] tabular-nums ${strong ? "font-semibold panel-fg-80" : "panel-fg-60"}`}>{label}</span>
      {children}
    </div>
  );
}

/**
 * The weather now: an icon and the temperature on a dark chip. `scaled` draws
 * it in em of the font size around it, for a layout box that fits it.
 */
export function WeatherNowChip({ weather, scaled = false }: { weather: WeatherData; scaled?: boolean }) {
  const NowIcon = screensaverWeatherIcon(weather.conditionMain ?? weather.condition, weather.conditionIcon);
  return (
    <div
      className={
        scaled
          ? "flex items-center gap-[0.75em] screensaver-panel border panel-fg-border rounded-[0.75em] px-[1em] py-[0.625em]"
          : "flex items-center gap-3 screensaver-panel border panel-fg-border rounded-xl px-4 py-2.5"
      }
      data-testid={scaled ? undefined : "screensaver-weather"}
    >
      {/* eslint-disable-next-line react-hooks/static-components -- screensaverWeatherIcon() hands back one of a fixed set of module-level icons, never a new component */}
      <NowIcon className={`${scaled ? "size-[1.75em]" : "size-7"} panel-fg`} strokeWidth={1.75} />
      <span className={`font-sans font-light ${scaled ? "text-[1.875em]" : "text-3xl"} panel-fg tabular-nums leading-none`}>
        {Math.round(weather.temp)}°
      </span>
    </div>
  );
}

function Column({
  label,
  labelClass,
  strong = false,
  className,
  children,
}: {
  label: string;
  labelClass: string;
  strong?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`flex-col items-center gap-1.5 px-2 min-w-[3.5rem] ${className ?? "flex"}`}>
      <span className={`${labelClass} tabular-nums ${strong ? "font-semibold panel-fg-80" : "panel-fg-60"}`}>{label}</span>
      {children}
    </div>
  );
}

/** Now, to the minute, moving on by itself, so a slot that has ended drops off. */
function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}
