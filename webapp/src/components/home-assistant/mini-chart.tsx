"use client";

import { useMemo } from "react";
import { AreaChart, Area, ResponsiveContainer, Tooltip } from "recharts";
import { useTimeFormat } from "@/hooks/use-time-format";
import { cn } from "@/lib/utils";
import type { EntityHistory } from "@/types/home-assistant";
import { useIntlLocale } from "@/hooks/use-intl-locale";
import { formatNumber } from "@/i18n/format-number";

interface MiniChartProps {
  history: EntityHistory | null | undefined;
  color?: string;
  unit?: string;
  showTooltip?: boolean;
  className?: string;
  height?: number;
}

/**
 * The chart's tooltip, declared once at module level so recharts gets the
 * same component on every render (one declared inside the chart was a new
 * type each time, remounted on every render).
 */
function MiniChartTooltip({ active, payload, unit, intlLocale, formatTime }: {
  unit?: string;
  intlLocale: string;
  formatTime: (date: Date) => string;
  active?: boolean;
  payload?: Array<{ payload: { timestamp: number; value: number | string } }>;
}) {
  if (!active || !payload || payload.length === 0) return null;

  const data = payload[0].payload;
  const time = formatTime(new Date(data.timestamp));

  return (
    <div className="bg-popover border rounded px-2 py-1 text-xs shadow">
      <span className="text-muted-foreground">{time}:</span>{" "}
      <span className="font-medium">
        {typeof data.value === "number" ? formatNumber(data.value, intlLocale, 1) : data.value}
        {unit && ` ${unit}`}
      </span>
    </div>
  );
}

export function MiniChart({
  history,
  color = "hsl(var(--energy-grid))",
  unit = "",
  showTooltip = true,
  className,
  height = 40,
}: MiniChartProps) {
  // Gradient ids must be DOM-id-safe; token strings contain "(" / ")" / spaces, so slugify.
  const gradientId = `miniGradient-${color.replace(/[^a-zA-Z0-9]/g, "")}`;
  const intlLocale = useIntlLocale();
  const { formatTime } = useTimeFormat();

  // Transform history data for chart
  const chartData = useMemo(() => {
    if (!history?.history?.length) return [];

    return history.history.map((point) => ({
      timestamp: new Date(point.timestamp).getTime(),
      value: point.state,
    }));
  }, [history]);

  if (chartData.length === 0) {
    return (
      <div
        className={cn(
          "flex items-center justify-center text-xs text-muted-foreground",
          className
        )}
        style={{ height }}
      >
        -
      </div>
    );
  }

  return (
    <div className={cn("w-full", className)} style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={chartData} margin={{ top: 0, right: 0, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor={color} stopOpacity={0.3} />
              <stop offset="95%" stopColor={color} stopOpacity={0} />
            </linearGradient>
          </defs>
          {showTooltip && <Tooltip content={<MiniChartTooltip unit={unit} intlLocale={intlLocale} formatTime={formatTime} />} />}
          <Area
            type="monotone"
            dataKey="value"
            stroke={color}
            fill={`url(#${gradientId})`}
            strokeWidth={1.5}
            dot={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

// Sparkline variant - even simpler, no tooltip
export function Sparkline({
  values,
  color = "#3B82F6",
  className,
  height = 24,
}: {
  values: number[];
  color?: string;
  className?: string;
  height?: number;
}) {
  const chartData = useMemo(() => {
    return values.map((value, index) => ({ index, value }));
  }, [values]);

  if (chartData.length < 2) {
    return null;
  }

  return (
    <div className={cn("w-full", className)} style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={chartData} margin={{ top: 0, right: 0, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id={`sparkGradient-${color.replace("#", "")}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="5%" stopColor={color} stopOpacity={0.2} />
              <stop offset="95%" stopColor={color} stopOpacity={0} />
            </linearGradient>
          </defs>
          <Area
            type="monotone"
            dataKey="value"
            stroke={color}
            fill={`url(#sparkGradient-${color.replace("#", "")})`}
            strokeWidth={1}
            dot={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}
