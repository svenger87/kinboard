import { cn } from "@/lib/utils";

/**
 * The product's logo, from the brand package's own SVGs (public/brand/,
 * copied unchanged from brand/tiedenwerk-brand-v1.2.1/logos). Never redrawn.
 *
 * Two images, one per theme: the primary artwork on light surfaces and the
 * `-dark` variant (Marsch tile, dark strokes, linen wordmark) on dark ones,
 * switched by the `.dark` class next-themes puts on <html>. CSS rather than
 * a theme hook, so the right one is there on the first paint and the logo
 * never flashes the wrong colours while the theme loads.
 *
 * Size it by height (`h-8`, `size-12`…); width follows the artwork. The
 * horizontal lock-up is meant for 140px wide and up, the mark for 24px and up.
 */
export type BrandLogoVariant = "mark" | "horizontal";

export function BrandLogo({
  variant = "horizontal",
  alt = "Tiedenwerk",
  className,
}: {
  variant?: BrandLogoVariant;
  /** Empty when a visible name next to it already says it. */
  alt?: string;
  className?: string;
}) {
  const box = variant === "mark" ? "aspect-square" : "aspect-[350/64]";
  return (
    <>
      <img
        src={`/brand/${variant}-primary.svg`}
        alt={alt}
        draggable={false}
        data-brand-logo={variant}
        className={cn("block w-auto dark:hidden", box, className)}
      />
      <img
        src={`/brand/${variant}-dark.svg`}
        alt={alt}
        draggable={false}
        data-brand-logo={`${variant}-dark`}
        className={cn("hidden w-auto dark:block", box, className)}
      />
    </>
  );
}
