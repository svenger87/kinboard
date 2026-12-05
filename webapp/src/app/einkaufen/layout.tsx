import type { Metadata, Viewport } from "next";
import { getTranslations } from "next-intl/server";

// In the page's language, like the manifest it points to (lib/pwa-manifest.ts).
// The Apple title is the home-screen label an iPhone keeps from the day the
// app was added; it is the manifest's short_name ("Einkauf" in German).
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("pwaManifest");
  return {
    title: t("shoppingAppTitle"),
    description: t("shoppingAppMetaDescription"),
    manifest: "/manifest-shopping.json",
    icons: {
      icon: [
        { url: "/icons/icon-shopping-192.png", sizes: "192x192", type: "image/png" },
        { url: "/icons/icon-shopping-512.png", sizes: "512x512", type: "image/png" },
      ],
      // Square and fully opaque, on the brand's Moor: iOS rounds the corners
      // itself and fills anything transparent with black, which is what the
      // rounded, transparent-cornered icon-shopping-192 got. Rendered at 180
      // from brand/…/shopping-pwa/shopping-maskable.svg, the way
      // /apple-touch-icon.png is rendered from the main maskable tile.
      apple: [
        { url: "/icons/apple-touch-icon-shopping.png", sizes: "180x180", type: "image/png" },
      ],
    },
    appleWebApp: {
      capable: true,
      statusBarStyle: "black-translucent",
      title: t("shoppingAppShortName"),
      startupImage: "/icons/icon-shopping-512.png",
    },
    other: {
      "mobile-web-app-capable": "yes",
    },
  };
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // No maximumScale/userScalable here. A nested layout's viewport replaces the
  // root one wholesale, so pinning them re-disabled pinch-to-zoom for the
  // shopping app alone — in a supermarket, on the screen most likely to be
  // read at arm's length, and with no browser zoom to fall back on once it is
  // installed to the home screen.
  viewportFit: "cover",
  // Matches manifest-shopping.json's theme_color (the brand's Moor), which
  // this meta overrides once the page is open.
  themeColor: "#1F4D46",
};

export default function EinkaufenLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
