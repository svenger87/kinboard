"use client";

import { useTranslations } from "next-intl";
import { formatCents } from "@/lib/pocket-money/format";
import { useIntlLocale } from "@/hooks/use-intl-locale";

interface Props {
  cents: number;
  currency: string;
  todayInterestCents?: number;
  className?: string;
}

export function BalanceDisplay({ cents, currency, todayInterestCents = 0, className = "" }: Props) {
  const t = useTranslations("pocketMoney");
  const intlLocale = useIntlLocale();
  return (
    <div className={`flex items-baseline gap-3 ${className}`}>
      <p className="text-5xl font-bold">{formatCents(cents, currency, intlLocale)}</p>
      {todayInterestCents > 0 && (
        <p className="text-base font-semibold text-success">
          + {formatCents(todayInterestCents, currency, intlLocale)} {t("todaySuffix")}
        </p>
      )}
    </div>
  );
}
