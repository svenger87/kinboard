import { getLocale, getTranslations } from "next-intl/server";
import { localeEntry } from "@/i18n/locales";
import { shoppingManifest, manifestResponse } from "@/lib/pwa-manifest";

// The standalone shopping list's web-app manifest, in the asker's language (lib/pwa-manifest.ts).
export const dynamic = "force-dynamic";

export async function GET() {
  const locale = await getLocale();
  const t = await getTranslations("pwaManifest");
  const entry = localeEntry(locale);
  return manifestResponse(shoppingManifest((key) => t(key), entry?.bcp47 ?? "en-US", entry?.dir ?? "ltr"));
}
