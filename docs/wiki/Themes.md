# Themes and locales

## Monthly themes

The accent color of the entire UI **rotates with the month**. January is frost blue, May is lilac, October is pumpkin orange, December is pine. Designed to make the wall display feel seasonal — you glance at it on a March morning and it's spring green; in November it's burgundy.

Defined in `webapp/src/lib/utils.ts` as `getMonthTheme()`. The same logic is mirrored in the CSS via `globals.css` setting `--month-primary` per month class.

The 12 themes:

| Month | Color | Hex |
|---|---|---|
| January | Frost Blue | `#3b82f6` |
| February | Rose Valentine | `#ec4899` |
| March | Spring Green | `#22c55e` |
| April | Cherry Blossom | `#f9a8d4` |
| May | Lilac | `#a855f7` |
| June | Ocean Blue | `#0ea5e9` |
| July | Sunflower | `#eab308` |
| August | Coral | `#f97316` |
| September | Amber | `#f59e0b` |
| October | Pumpkin | `#ea580c` |
| November | Burgundy | `#7f1d1d` |
| December | Pine | `#166534` |

### Manual override

In **Settings → Design** you can pick any of the 12 themes manually, overriding the monthly default. Click any other tile to set the override; click **Back to automatic** to clear it. The override is per-family (everyone in your household sees the same theme).

<img src="images/settings-theme.png" alt="Settings — theme: monthly theme grid and current selection" width="420"/>

The decorative names ("Frost Blue", "Pumpkin", etc.) are kept in English in both locales — they're branding, not user-facing labels. The actual month names beneath each tile localize via `date-fns`.

Besides the accent, the month puts a **wash** over every page: a soft glow of its colour from the top and a faint rise from the bottom, a little stronger in dark mode. It is one fixed layer for the whole app (`body::before` in `globals.css`), drawn once, so it costs a Raspberry Pi nothing after the first paint.

## Neutral tone (palettes)

Settings → Design → **Neutral tone** sets the colour of the whole screen: background, cards, borders and muted text. *Tiedenwerk* (the brand's own palette, the default), *Sand* (warm brown, the default before the rename), *Sage* (olive green), *Warm grey* (grey with a little warmth) and *Graphite* (no tint). The month keeps the accent and the wash, so the two combine. Per family, like the month.

In dark mode the palettes carry their tint at 20–30% saturation (Warm grey less, Graphite none), so they stay apart on a wall display: any two dark palettes' cards are at least 5 ΔE apart, and muted text stays at 4.5:1 or more on every surface (`e2e/palette-tint.spec.ts`). The picker's swatches show the mode the device is in.

## Dark / light mode

Settings → Design → **Dark mode** toggle. Defaults to dark (the kitchen wall display use case). Light mode also works for desktop browsers.

The toggle stores the preference in localStorage; the system preference (`prefers-color-scheme`) is the initial default.

## Time format

Settings → Design → **24-hour format** toggle. Affects the clock widget + every event/todo time across the app. Stored in `settings.theme.use24Hour`.

Settings → Design → **Show seconds** toggle. Adds `:ss` to the clock widget. Stored in `settings.theme.showSeconds`.

## Text size

Settings → Design → **Text size**: three sizes (Normal / Large / XL). Stored **per device** in `localStorage`, not per family — so a wall kiosk can go large enough to read from across the kitchen while everyone's phones stay at a normal size. Applies app-wide, not just the clock.

## Animations

Settings → Design → **Animations**: On / Reduced / Off, stored **per device** like the text size, so a Raspberry Pi on the wall can turn them off while phones and tablets keep them.

- **On** animates, unless the device itself asks for reduced motion (the operating system's accessibility setting), in which case it behaves as Reduced.
- **Reduced** stops anything that moves across the screen or loops: page transitions, shimmer, the creatures, the energy flow, the marquee.
- **Off** also leaves out fades and still decorative effects. Use it on a display that stutters.

The choice applies from the first frame after a reload. A Pi in Chromium kiosk mode doesn't need a launch flag for this any more.

For contributors: the level is on `<html data-motion="full|reduced|off">`. Anything that animates should ask `useMotion()` / `motionLevel()` (`lib/motion.ts`), key CSS off `:root:not([data-motion="full"])`, or use the Tailwind variant `reduce-motion:`. A check in `e2e/motion.spec.ts` fails on direct `prefers-reduced-motion` queries, framer's `useReducedMotion` and Tailwind's `motion-reduce:`, because none of those see the switch.

## Locales

Tiedenwerk ships **English (en)**, **German (de)**, **French (fr)** and **Simplified Chinese (zh)**. The whole UI is translated — about 5,900 strings per language, checked in CI (keys, ICU syntax, placeholders and plural forms). Push notification text also follows the family's chosen language, with the plural forms each language needs, not just the UI.

### Switching locale

**Settings → Language** has two choices — no browser console needed:

- **This screen** sets a `NEXT_LOCALE` cookie for the current device, so each device can run its own language. If the family has no language yet, it becomes the family's too.
- **Family language** is what the server speaks on the family's behalf, with no screen to ask: push notifications, cron messages, assistant texts and holiday names. Switching a screen never changes it.

When the family has no saved language, the server uses its holiday region's language (German for DE/AT/CH/LI, French for FR/BE/LU/MC), then English.

Public holidays have their own page, **Settings → Holidays**, independent of the UI locale: a German-speaking family can live in Vienna or Zürich. See [Calendar → Holidays](Calendar#holidays).

### Architecture

- `next-intl` for everything user-facing, with no locale in the URL: the `NEXT_LOCALE` cookie, then the browser's `Accept-Language`, then English
- One list of languages, `webapp/src/i18n/locales.ts` (`LOCALES`: code, native name, default Intl tag, maintained or community, writing direction). The pickers, the server, the CI check and the per-language tables all read it
- Bundles in `webapp/messages/<code>.json`, one per language. Each is laid over English (`src/i18n/request.ts`, our own `deepMerge`), so a key a language lacks reads in English instead of as its key path
- Each component uses `useTranslations("namespace")(key)` rather than hardcoded strings
- Date / time / number formatting in the screen's language, written the way the family's holiday region writes it (German in Austria says "Jänner", in Switzerland 1'234.50; no region, or a region that doesn't speak the language, gives the language's default). Components use `useDateFnsLocale()` with `date-fns` and `useIntlLocale()` with `Intl` (`src/hooks/use-intl-locale.ts`), and `formatDay(date, intlLocale, style)` (`src/lib/format-day.ts`) for a day and month, never a pattern like `"d. MMM"` that fixes one language's order; the server uses `getFamilyFormat()`. The countries each language follows are `regions` in `src/i18n/locale-data.ts`. Never a hard-coded `"de-DE"` or `"en-US"` for anything a person reads

The bundles are deeply nested by feature. Top-level namespaces:

```
common, components, nav, holidays, shoppingCategories, mealHints,
cameras, notes, schedule, birthdays, todos, meals, recipes, shopping,
settings (with widgets, theme, screensaver, weather, notifications,
bring, devices, cameras, people, homeassistant, homeassistantRooms,
homeassistantEnergy, photos, google, tesla, schedule sub-namespaces),
einkaufen, calendar, weather, homeAutomation, dashboard, clock,
todayStrip, mealPlanWidget, tesla, familyMembers, tasksWidget,
notesWidget, wasteCollectionWidget, weekOverviewWidget,
upcomingEvents, birthdayWidget, scheduleWidget, energy, join
```

## Adding a new locale

The steps, the two tiers (maintained and community) and the tools are in [CONTRIBUTING.md → Translations](https://github.com/svenger87/tiedenwerk/blob/main/CONTRIBUTING.md#translations). In short: one entry in `src/i18n/locales.ts`, a `messages/<code>.json` started with `npm run i18n:missing -- <code> --json`, and the per-language tables `tsc` asks for. Partial coverage is fine: missing keys read in English.

## Adding new strings

Add every new key to each maintained language: `en.json`, `de.json`, `fr.json` and `zh.json` today. CI's *i18n bundles* job (`npm run i18n:check`) fails the PR when one is missing, when a translation's `{placeholders}` differ from English's, or when a plural lacks a form its language needs.

Convention for new keys:

- Use `camelCase` for keys
- Group by feature in a sub-namespace (`feature.subfeature.specificThing`)
- For enum values (kebab-case in code, like `"bed-double"`), use a `_` separator in the translation key (`iconLabel_bedDouble`) — JSON keys can't contain hyphens cleanly

For plurals, use ICU MessageFormat:

```json
{
  "itemCount": "{count, plural, one {# item} other {# items}}"
}
```

For inline-styled chunks, use `t.rich()` with named tags:

```json
{
  "presenceUnavailableHint": "Enable it in <link>device settings</link>."
}
```

```tsx
{t.rich("presenceUnavailableHint", {
  link: (chunks) => <span className="text-month-primary">{chunks}</span>
})}
```

## German-specific gotchas

- The original repo was German-first; many internal IDs in DB still use German keys (e.g. `obst_gemuese` for the fruits-and-vegetables shopping category). Don't rename these — they're stable identifiers; only the displayed labels are translated.
- Holidays come from the bundled date-holidays data (`webapp/src/lib/holidays/`, regenerated with `npm run holidays:data` from the pinned package); Tiedenwerk's own names, emoji and deliberate differences live in `curated.ts` and `overrides.ts`.

## Related

- [Architecture](Architecture) — where the i18n bundles live
- [Calendar](Calendar#holidays) — where the country picker's effect shows up
- See [`webapp/messages/en.json`](https://github.com/svenger87/tiedenwerk/blob/main/webapp/messages/en.json) for the source of truth
