import type { Metadata, Viewport } from "next";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages, getTranslations } from "next-intl/server";
import { localeEntry } from "@/i18n/locales";
import "./globals.css";
import "./brand.css";
import { Providers } from "./providers";
import { getMonthTheme } from "@/lib/utils";
import { ChunkErrorRecovery } from "@/components/chunk-error-recovery";
import {
  display,
  sans,
  mono,
  displayRounded,
  sansRounded,
  displayClean,
  sansClean,
  displaySerif,
  displayClassic,
  sansClassic,
  cjkNotoSans,
  cjkNotoSerif,
  cjkZcoolKuaile,
} from "./fonts";
import { legacyKongPageScript } from "@/lib/db/legacy-kong";
import { MOTION_INIT_SCRIPT } from "@/lib/motion";
import { FESTIVAL_INIT_SCRIPT } from "@/lib/festival-settings";
import { FESTIVAL_CSS } from "@/lib/festivals/kits";
import { DEFAULT_PALETTE_CLASS, PALETTE_INIT_SCRIPT } from "@/lib/palette";
import { STORAGE_MIGRATION_INIT_SCRIPT } from "@/lib/storage-keys";

export const metadata: Metadata = {
  title: "Tiedenwerk",
  description: "A self-hosted family dashboard — calendar, weather, photos, shopping, and smart home on one screen.",
  manifest: "/manifest.json",
  icons: {
    icon: [
      { url: "/favicon.png", type: "image/png" },
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [
      { url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
    ],
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "Tiedenwerk",
    startupImage: "/apple-touch-icon.png",
  },
  other: {
    "mobile-web-app-capable": "yes",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // No maximumScale/userScalable: pinch-to-zoom stays available (WCAG 1.4.4).
  // As an installed PWA there is no browser zoom UI to fall back on, so
  // locking the scale would leave dense views (calendar, meals, timetable)
  // unreadable with no way out.
  // The default palette's background (brand tokens: linen in light, the
  // dark background in dark), so the browser's bar meets the page. Only the
  // system scheme can pick between them; iOS ignores it under the
  // black-translucent status bar.
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#F7F5EF" },
    { media: "(prefers-color-scheme: dark)", color: "#182521" },
  ],
  viewportFit: "cover",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const monthTheme = getMonthTheme();
  const locale = await getLocale();
  const messages = await getMessages();
  const t = await getTranslations("common");
  // Null on every install but one still behind a pre-1.15 Kong, whose
  // browser needs the anon key as `apikey` (lib/db/legacy-kong.ts).
  const kongPageScript = legacyKongPageScript();

  return (
    <html lang={locale} dir={localeEntry(locale)?.dir ?? "ltr"} className={`${monthTheme} ${DEFAULT_PALETTE_CLASS}`} suppressHydrationWarning>
      <body
        className={`${display.variable} ${sans.variable} ${mono.variable} ${displayRounded.variable} ${sansRounded.variable} ${displayClean.variable} ${sansClean.variable} ${displaySerif.variable} ${displayClassic.variable} ${sansClassic.variable} ${cjkNotoSans.variable} ${cjkNotoSerif.variable} ${cjkZcoolKuaile.variable} font-sans antialiased min-h-page bg-background`}
      >
        {/* First of all: storage keys saved under the old name move to the new one,
            so the scripts below and the app find them (lib/storage-keys.ts; until 2.0). */}
        <script dangerouslySetInnerHTML={{ __html: STORAGE_MIGRATION_INIT_SCRIPT }} />
        {/* Before anything paints: the palette this device last showed, so a family
            on another one than the default does not see the default flash in (lib/palette.ts). */}
        <script dangerouslySetInnerHTML={{ __html: PALETTE_INIT_SCRIPT }} />
        {/* Before anything paints: this device's animation level (lib/motion.ts). */}
        <script dangerouslySetInnerHTML={{ __html: MOTION_INIT_SCRIPT }} />
        {/* …and the festival it last showed, so the wash and the dressing are there from the first frame (RFC-020). */}
        <script dangerouslySetInnerHTML={{ __html: FESTIVAL_INIT_SCRIPT }} />
        {/* Every festival's wash and dressing, keyed off <html data-festival> (lib/festivals/kits/). */}
        <style id="festival-css" dangerouslySetInnerHTML={{ __html: FESTIVAL_CSS }} />
        {/* No window.__ENV since 1.18 (RFC-024 §4.6 step 3): the database client needs
            neither an address nor a key, except behind a pre-1.15 Kong. */}
        {kongPageScript && <script dangerouslySetInnerHTML={{ __html: kongPageScript }} />}
        <a href="#main-content" className="skip-link">
          {t("skipToMain")}
        </a>
        <ChunkErrorRecovery />
        <NextIntlClientProvider locale={locale} messages={messages}>
          <Providers>{children}</Providers>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
