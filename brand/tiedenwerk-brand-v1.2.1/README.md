# Tiedenwerk — Brand system v1.2.1
Nordic Living × Nordic Engineering. Rooted in Emsland. Built for everyone.

**Positionierung:** Ein gemeinsamer Ort für Zeit, Aufgaben und vernetzten Alltag. Für Familien und Teams.
**Claim:** Make time for what matters. / Mehr Zeit für das, was zählt.

## Regeln
- Wortmarke immer kleingeschrieben im Logo, Tiedenwerk im Fließtext. SVG-Wortmarken sind Pfade, keine Font-Abhängigkeit.
- Bildmarke: TW, unverändert. Schutzraum mindestens 1/4 der Symbolbreite. Horizontal ab 140 px, Symbol ab 24 px; 16 px nur Favicon.
- Moor und Linen dominieren; Marsch sekundär; Klinker sparsam, nicht für kleinen Text. Keine Verläufe, Schattenorgien oder Tierfiguren auf Markenflächen. Tierfiguren als App-Inhalte (z. B. Home-Creatures) bleiben ausdrücklich erlaubt.
- Manrope für Überschriften, Inter für UI und Fließtext; Schrift separat aus offizieller Quelle beziehen.
- Der Charakter nur in Onboarding, Empty States und Feedback. Nie im Logo, nie bei kritischen Fehlern. Animation optional; bei prefers-reduced-motion statische Variante verwenden.
- 4-px-Raster, 10-px Standardradius, klare Hierarchie. Kontrast vor Dekoration.
- Tailwind v4: tokens/tailwind-v4.css importieren; .dark am Root. Bestehende shadcn-Tokens gezielt abgleichen.

## Status
Markenbasis für App, Website und Home-Assistant-Integration. Keine Schriftdateien enthalten. SVG-Animation ist kein Lottie-Export.

## Build
Run `pip install -r scripts/requirements.txt` and `python scripts/generate.py` from this folder. Use brand.css independently of user themes; theme.css and Tailwind v4 sample are optional, not drop-in replacements. The wordmark is outlined vector, no font dependency.

## v1.1 usage
- Dark surfaces: use `logos/*-dark.svg` (Marsch tile, dark strokes); inverse remains available.
- Android notification badge: use `app-icons/notification-badge.svg` or its transparent PNG exports, never mark-white.
- Marsch on Linen: decorative only. Klinker on Linen: large text or meaningful icons only.
- Use input token for control outlines; border is decorative only. Dark destructive uses dark foreground.


## v1.2.1 — Shopping PWA, GitHub and Home Assistant

- `shopping-pwa/` has a distinct shopping bag/check symbol plus regular, dark and maskable PNGs. Existing `/einkaufen` URLs preserved.
- `github/app/` and `github/homeassistant/` contain independently art-directed GitHub README banners (1280 × 400, SVG and PNG).
- `homeassistant/brand/` has all eight required 2026.3+ integration brand PNG variants (icon 256/512; logo 1024x256/2048x512), dark versions included.
- `homeassistant/assets/` contains source SVGs and additional README marketing assets.
- Run `python scripts/generate.py` to reproduce all visual exports, including extension assets.

## Compact Home Assistant lockup (1.2.1)
Use logo.png and dark_logo.png (including @2x) without a subtitle in HA/HACS. The full integration descriptor is reserved for banners and the separate *-marketing.svg masters. Do not add small text to compact logos.
