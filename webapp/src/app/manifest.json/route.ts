import { getLocale, getTranslations } from "next-intl/server";
import { localeEntry } from "@/i18n/locales";
import { mainManifest, manifestResponse } from "@/lib/pwa-manifest";

// Tiedenwerk's web-app manifest, in the asker's language (lib/pwa-manifest.ts).
export const dynamic = "force-dynamic";

export async function GET() {
  const locale = await getLocale();
  const t = await getTranslations("pwaManifest");
  const entry = localeEntry(locale);
  return manifestResponse(mainManifest((key) => t(key), entry?.bcp47 ?? "en-US", entry?.dir ?? "ltr"));
}
