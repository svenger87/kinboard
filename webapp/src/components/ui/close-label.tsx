"use client"

import { useTranslations } from "next-intl"

/**
 * The screen-reader name of a dialog's or a sheet's ✕, in the screen's
 * language. It was the literal "Close" in every language.
 */
export function CloseLabel() {
  const t = useTranslations("common")
  return <span className="sr-only">{t("close")}</span>
}
