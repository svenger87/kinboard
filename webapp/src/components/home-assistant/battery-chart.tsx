"use client";

import { useMemo } from "react";
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  ReferenceLine,
} from "recharts";
import { useTranslations } from "next-intl";
import { useTimeFormat } from "@/hooks/use-time-format";
import { cn } from "@/lib/utils";
import type { EntityHistory } from "@/types/home-assistant";
import { useIntlLocale } from "@/hooks/use-intl-locale";

interface BatteryChartProps {
  history: EntityHistory | undefined;
  height?: number;
  className?: string;
  period: "today" | "week" | "month" | "year";
}

/**
 * The chart's tooltip, declared once at module level so recharts gets the
 * same component on every render (one declared inside the chart was a new
 * type each time, remounted on every render).
 */
function BatteryChartTooltip({ active, payload, label, period, intlLocale, formatTime }: {
  period: string;
  intlLocale: string;
  formatTime: (date: Date) => string;
  active?: boolean;
  payload?: Array<{ value: number }>;
  label?: number;
}) {
  if (!active || !payload?.[0] || !label) return null;
  const date = new Date(label);
  const timeStr = period === "today"
    ? formatTime(date)
    : `${date.toLocaleDateString(intlLocale, { weekday: "short", day: "2-digit", month: "2-digit" })} ${formatTime(date)}`;

  return (
    <div className="bg-popover border rounded-lg px-3 py-2 elev-md">
      <p className="text-xs text-muted-foreground">{timeStr}</p>
      <p className="text-sm font-medium">{Math.round(payload[0].value)}%</p>
    </div>
  );
}

export function BatteryChart({
  history,
  height = 120,
  className,
  period,
}: BatteryChartProps) {
  const t = useTranslations("homeAutomation.charts");
  const intlLocale = useIntlLocale();
  const { formatTime } = useTimeFormat();

  // Process data
  const chartData = useMemo(() => {
    if (!history || history.history.length === 0) return [];

    // Aggregate based on period
    const intervalMinutes: Record<string, number> = {
      today: 10,
      week: 60,
      month: 120,
      year: 720,
    };

    const interval = (intervalMinutes[period] || 10) * 60 * 1000;
    const dataMap = new Map<number, number[]>();

    history.history.forEach((point) => {
      const timestamp = new Date(point.timestamp).getTime();
      const rounded = Math.floor(timestamp / interval) * interval;
      if (!dataMap.has(rounded)) {
        dataMap.set(rounded, []);
      }
      dataMap.get(rounded)!.push(point.state);
    });

    return Array.from(dataMap.entries())
      .map(([timestamp, values]) => ({
        timestamp,
        soc: values.reduce((a, b) => a + b, 0) / values.length,
      }))
      .sort((a, b) => a.timestamp - b.timestamp);
  }, [history, period]);

  /*
    Times follow the household's 24-hour setting, not the interface language.

    These formatted with `toLocaleTimeString` against the interface locale,
    which takes the clock from the language — so an English install was pinned
    to 12-hour and a German one to 24-hour, whatever the switch under
    Settings → Design said. Same class as
    issue #227: a time drawn somewhere that never asked the setting. Where a
    label carries a date as well, the date keeps its locale formatting and only
    the time comes from `formatTime`.
  */
  const formatXAxis = (timestamp: number) => {
    const date = new Date(timestamp);
    if (period === "today") {
      return formatTime(date);
    }
    return date.toLocaleDateString(intlLocale, { weekday: "short", day: "2-digit" });
  };

  if (chartData.length === 0) {
    return (
      <div className={cn("flex items-center justify-center text-muted-foreground text-sm", className)} style={{ height }}>
        {t("noData")}
      </div>
    );
  }

  // Determine color based on current SoC — functional thresholds, theme tokens.
  const currentSoc = chartData[chartData.length - 1]?.soc || 0;
  const color =
    currentSoc > 50
      ? "hsl(var(--energy-battery))"
      : currentSoc > 20
        ? "hsl(var(--warning))"
        : "hsl(var(--destructive))";

  return (
    <div className={className}>
      <ResponsiveContainer width="100%" height={height}>
        {/*
          left: 0, not a negative margin. Pulling the chart left drags the y-axis
          partly off the SVG, and recharts clips whatever ends up outside — which
          is what ate the leading digit of "100%" and left a column of "00%".
          The axis width below is what reserves the space now.
        */}
        <AreaChart data={chartData} margin={{ top: 5, right: 5, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id="socGradient" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.3} />
              <stop offset="100%" stopColor={color} stopOpacity={0} />
            </linearGradient>
          </defs>

          <XAxis
            dataKey="timestamp"
            tickFormatter={formatXAxis}
            tick={{ fontSize: 12, fill: "currentColor", opacity: 0.6 }}
            axisLine={false}
            tickLine={false}
            interval="preserveStartEnd"
            minTickGap={80}
          />

          <YAxis
            domain={[0, 100]}
            tick={{ fontSize: 12, fill: "currentColor", opacity: 0.6 }}
            axisLine={false}
            tickLine={false}
            tickFormatter={(v) => `${v}%`}
            // Room for the longest label in the fixed 0-100 domain ("100%").
            // Recharts clips tick text rather than growing the axis to fit.
            width={44}
          />

          <Tooltip content={<BatteryChartTooltip period={period} intlLocale={intlLocale} formatTime={formatTime} />} />

          <ReferenceLine y={20} stroke="hsl(var(--destructive))" strokeDasharray="3 3" strokeOpacity={0.5} />
          <ReferenceLine y={80} stroke="hsl(var(--energy-battery))" strokeDasharray="3 3" strokeOpacity={0.5} />

          <Area
            type="monotone"
            dataKey="soc"
            stroke={color}
            fill="url(#socGradient)"
            strokeWidth={2}
            dot={false}
            connectNulls
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}
