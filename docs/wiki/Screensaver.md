# Screensaver

When the kiosk is idle, Tiedenwerk switches to a fullscreen screensaver — a slow photo carousel with a clock overlay, optional news ticker, and presence-aware activation.

## What's on the screensaver

Top → bottom:

1. **Background photo** — fades between images from the configured photo source ([Immich](Immich), a DLNA server, an iCloud Shared Album or Unsplash — see [Photos](Photos))
2. **Clock + date** (bottom-left) — large, low-contrast white-on-photo; in the hour before an event that starts at a time, a line under the date counts down to it ("Fußball – noch 35 Minuten!" for a child's event, "Zahnarzt in 35 Min." for anyone else's)
3. **Photo credit** (bottom-center) — photographer name + location, small text
4. **Upcoming events** (bottom-right) — the next 4 by default; 1 to 5 under **Settings → Screensaver → Events**
5. **Birthdays** (under the events) — those in the next 30 days, 3 by default; **Settings → Screensaver → Birthdays** turns them off or sets 1 to 5
6. **Solar widget** — if energy integration on screensaver is toggled, current solar production
7. **Tesla widget** — if Tesla integration on screensaver is toggled (battery, range)
8. **News headlines** — RSS-fed news headlines, slowly rotating
9. **"Touch to unlock" hint** — subtle, top-center

Tapping anywhere dismisses the screensaver and returns to the dashboard.

**Your own arrangement.** The list above is the built-in screensaver. Under **Settings → Layouts** a family can arrange it themselves: place and size each widget on a grid, pick its text size, and assign the layout to a wall screen or make it the default for portrait or landscape screens. See [Layouts](Layouts).

**At night**, if *Night* is switched on under Settings → Screensaver, all of the above gives way to a dim clock on black during the family's bedtime (set under Settings → Creatures; 20:00 to 06:30 unless changed). No photos are loaded meanwhile. A touch wakes the screen as usual.

## Photo sources

Four configurable sources, picked in **Settings → Photos**. The same choice
feeds the screensaver, the [Photos page](Photos) and the dashboard photo
widget, so a library is connected once — see [Photos](Photos) for setting each
one up.

| Source | Needs | Also browsable |
| --- | --- | --- |
| [Immich](Immich) | Server URL + API key | Yes, by album |
| DLNA media server | The server's description URL | Yes, by folder |
| iCloud Shared Album | The album's public link | Yes |
| Unsplash | Nothing | No — screensaver only |

### Immich

If you have a self-hosted [Immich](https://immich.app/) instance, point Tiedenwerk at it + pick an album — either a specific one or an auto-rotating monthly one. See [Immich → Album naming for monthly auto mode](Immich#album-naming-for-monthly-auto-mode) for how the monthly match works.

The "monthly album" mode pairs nicely with a Smart Album in Immich that filters photos taken in this month across all years — your kitchen wall shows mid-May 2024 photos in mid-May 2026.

See [Immich](Immich) for the connection setup.

### DLNA media server

A NAS already sharing photos over DLNA needs no account and no API key — paste
the server's description URL and pick a folder. Tiedenwerk cannot discover the
server by itself, because discovery is a multicast broadcast its container
never receives. Full setup in [Photos → DLNA media server](Photos#dlna-media-server).

### iCloud Shared Album

Turn on **Public Website** for an album on the iPhone and paste the link. No
Apple ID, no password, and photos added later appear on their own. Full setup
in [Photos → iCloud Shared Album](Photos#icloud-shared-album).

### Unsplash

If you don't have Immich (or don't want to share family photos with the wall display), Unsplash is the fallback. It feeds the screensaver only — it cannot be browsed on the Photos page, because it is a curated set that rotates monthly rather than an album of yours, and paging through it would burn a rate limit shared by the whole instance. Per-month "search terms" generate a curated stream:

| Month | Default search terms |
|---|---|
| January | winter landscape, frost architecture, frozen lake, snowy forest |
| April | cherry blossom, tulip field, blooming orchard, raindrops |
| July | beach sunset, milky way, mediterranean alley, alpine lake |
| December | christmas market, snow factory, candles cozy, fireplace |

(See `webapp/src/lib/unsplash-defaults.ts` for the full list.)

The terms rotate **hourly** — every hour, the screensaver picks a fresh term and refreshes the photo. Customize per-month terms in [Settings → Photos](Immich).

## Photo rotation

Every **30 seconds** by default (configurable 10 s – 5 min), the photo cross-fades to the next one in the source. Smooth `framer-motion` transition, dimmed so the clock overlay stays readable.

## Presence-aware activation

If you've configured an [LD2410 presence sensor](Presence-Sensor) for this device, screensaver behavior changes. With the [desktop app](Desktop-App) there is nothing more to set up. A hand-built kiosk's sensor script needs the same token as the server (`TIEDENWERK_PRESENCE_TOKEN` on the kiosk, or its old name `KINBOARD_PRESENCE_TOKEN`, `PRESENCE_SENSOR_TOKEN` in `webapp/docker/.env`); without it the server refuses its reports and the screensaver falls back to the inactivity timeout.

- **No presence detected for N seconds** (default 30) → screensaver activates immediately (or display blacks out, depending on mode)
- **Presence detected** → screensaver dismisses, dashboard returns

Without a presence sensor, the screensaver activates after the configured **inactivity timeout** (default 5 minutes; configurable 1 / 2 / 5 / 10 minutes / off).

Configure in **Settings → Screensaver**.

## Two presence modes

When a sensor is present, the screensaver's *Control mode* is **Screensaver only**: photos, display backlight on. **Display off (DPMS)** is shown but greyed out, because a page can't power a screen down. Switching the display off is done:

- by the [desktop app](Desktop-App): per device under **Settings → Devices → During the day / At night** ([Wall screen → The display](Wall-Screen#the-display-night-and-day));
- on a hand-built kiosk, by its presence script on its own timer ([Presence sensor](Presence-Sensor)).

## News ticker

The screensaver pulls headlines from an RSS feed (configured family-wide). When a news article rotates in:

- Headline + source + relative time ("3 hr ago")
- Image (if the feed includes one) for the latest 1-2 articles
- Tap → expands into a modal with the full description and a "Read article" button that opens the source in the browser

Tapping the screensaver doesn't dismiss it when a news modal is open — only the modal close button does.

> Auto-close: news modals close themselves after 5 minutes of inactivity to prevent the kitchen wall from being stuck on a news article forever.

## Configuration cheat sheet

| Setting | Path |
|---|---|
| Photo source | Settings → Photos |
| Inactivity timeout | Settings → Screensaver |
| Display off by day / at night (desktop app) | Settings → Devices |
| Presence delay | Settings → Screensaver |
| Photo rotation interval | Settings → Screensaver |
| News on the screensaver, large clock and events | Settings → Screensaver |
| Your own arrangement of the widgets, per screen | Settings → Layouts ([Layouts](Layouts)) |
| How many events (1–5) | Settings → Screensaver → Events |
| The countdown line under the clock | Settings → Screensaver → Next event under the clock |
| Night: a dim clock only, during the family's bedtime | Settings → Screensaver → Night (times under Settings → Creatures) |
| The children's creatures along the bottom | Settings → Creatures → Creatures on the screensaver |
| Birthdays on or off, and how many (1–5) | Settings → Screensaver → Birthdays |
| Show solar / Tesla widgets on screensaver | Settings → Home Assistant → Energy / Settings → Tesla |

## Patterns that work well

- **Family photo nostalgia mode**: Immich monthly album → kitchen wall shows photos from this same time of year, every year. "Oh look, that was when she was tiny."
- **Ambient art mode**: Unsplash with curated month terms, presence "Screensaver only". The kitchen wall is wallpaper when the room is empty.
- **Power saver mode**: presence sensor + "Display off" → wall is dark unless someone walks up.

## What's not supported

- **Multiple photo sources mixed.** Pick one — Immich or Unsplash, not both.
- **Audio/music on the screensaver.** Photos only.
- **Per-room or per-time-of-day photo sets.** One source per family.
- **Custom widgets on the screensaver.** The widgets are the ones listed above; [Layouts](Layouts) arrange them, but adding a new kind of widget is a code change.

## Related

- [Layouts](Layouts) — arranging the screensaver's widgets yourself, per screen
- [Immich](Immich) — Immich photo source setup
- [Presence-Sensor](Presence-Sensor) — LD2410 hardware + script
- [Themes](Themes) — locale-aware date formatting on the screensaver
