<!--
Draft for the GitHub release of the launch version. Before publishing:
  - the launch version is 1.50.0 (owner, 2026-11-25): a visible jump for the relaunch that
    stays below 2.0, so every "until 2.0" promise holds as written. An RC before it is 1.50.0-rc.N;
  - check the links resolve after the repository rename.
-->

# Tiedenwerk 1.50.0

**Kinboard is now called Tiedenwerk.** Same app, same people behind it, a new
name. Over the past year about a dozen other projects turned up under the
name Kinboard, several of them family dashboards and two of them commercial,
and people were already mixing us up. I want a family looking for this
project, a contributor linking to it, or someone sending a security report to
land here and nowhere else. The whole story, and your ideas for the name, are
in discussion #501 (github.com/svenger87/tiedenwerk/discussions/501).

**Why Tiedenwerk.** *Tied* is Low German for time, *Tieden* are times. It is
how people talk in the Emsland, where this project comes from. *Werk* is the
work and the craft, like the *Uhrwerk* in a clock, the part that keeps time
running. So Tiedenwerk is roughly "the works that keep a family's times
running", which is what the screen on the kitchen wall does all day. It is
also a name nobody else uses, so it can stay ours. Rooted in Emsland, built
for everyone.

**Nothing breaks.** Your data, devices, photos, calendars and settings stay
exactly as they are, and nobody has to join again. For most families there is
nothing to do at all.

---

## What you need to do

Find your kind of install. Most rows say "nothing".

| How you run it | What to do |
|---|---|
| Our compose files, with `git pull` and `./start.sh up` (the installer, Windows autostart) | Nothing. The pull brings the new image name along. |
| The Diun auto-update | Nothing. The next update switches over by itself. |
| Watchtower, or a fixed tag (`latest`, `next`, `1.17`, a version) | Nothing for now. Every release is published under both names with the same tags until 2.0. Switching is one line. |
| Your own compose file | Change the `image:` line from `ghcr.io/svenger87/kinboard:<tag>` to `ghcr.io/svenger87/tiedenwerk:<tag>`, keep your tag, then `docker compose pull && docker compose up -d`. Settings shows a note about the new name until you also add `TIEDENWERK_IMAGE: tiedenwerk` to the webapp's `environment:`, or hide it. |
| Home Assistant integration (HACS) | Update it in HACS and restart Home Assistant, then add the Tiedenwerk integration and choose *Take over the Kinboard setup*: your entities keep their history and settings. Entity ids, actions and events now start with `tiedenwerk` instead of `kinboard`; **Settings → Repairs** lists every automation, script and dashboard that still uses an old name. The `kinboard.*` actions are gone, so change those calls to `tiedenwerk.*`. |
| The app on phones and tablets | Keeps working. Android picks up the new name and icon by itself; on iPhone and iPad, remove the icon from the home screen and add it again from Safari. |
| Calendar subscriptions (Google, Apple, Outlook) | Nothing. The links stay the same and no event shows up twice. |
| AI assistants (ChatGPT, Claude) | On your own server: nothing. On the public demo: remove it there and add it again. |
| Push notifications, backups | Nothing. Backups from before the rename restore as before. |
| Colours | Everyone on *Sand*, the old default, gets Tiedenwerk's own palette. Prefer Sand? One click in Settings → Design → Neutral tone, and it stays. Sage, Warm grey and Graphite are kept. |
| `KINBOARD_*` settings in `.env` or on a kiosk | Nothing. They keep working until 2.0; `./start.sh migrate-env` renames them if you want. |
| Folder and container names (`kinboard-db`, `kinboard-webapp`, …) | Nothing. Your install keeps its folder and its `kinboard-*` containers. Only new installs are called `tiedenwerk`. |

One more thing: from this release on, Docker Compose 2.3 or newer is needed
(it came out in March 2022; `docker compose version` shows yours).

Every case step by step is in
[UPGRADING.md](https://github.com/svenger87/tiedenwerk/blob/main/UPGRADING.md#kinboard-is-now-tiedenwerk--what-you-need-to-do).

## A new licence

From this release on, Tiedenwerk is licensed under the **GNU Affero General
Public License 3.0** (AGPL-3.0-only).

In plain words:

- **Running it for your family stays free and unchanged.** At home or on a
  server you rent, you may use it, change it and share it.
- **If you pass it on, or run a changed version for others, you share the
  source.** Whoever hands out copies, modified or not, or sells devices with it
  installed passes them on under the AGPL with the complete source code.
  Whoever runs a modified version as a service other people use over a network
  has to offer those users the complete source code of that version. The
  licence text is what counts; this is a summary.
- **Releases before this one keep their licence**: the MIT License up to and
  including v1.12.1-rc.3, the PolyForm Noncommercial License 1.0.0 after that.
- **A commercial licence is available on request**, for anyone who wants to
  build Tiedenwerk into a product or service without publishing their changes.

The name and the logos are a separate matter from the code; `TRADEMARK.md`
says what is fine and what needs asking.

## What stays the same

These are promises:

- **The old image name `ghcr.io/svenger87/kinboard` keeps receiving every
  release until 2.0**, with the same tags and the very same image as the new
  name.
- **Settings named `KINBOARD_*` keep working until 2.0.** Where both the old
  and the new name are set, the new one wins.
- **Calendar event IDs don't change**, so subscribed calendars don't fill up
  with duplicates.

## Also in this release

- **Arrange Home on each wall screen yourself.** A layout in Settings →
  Layouts now arranges Home as well as the screensaver, on the same grid, and
  a designed Home always fits on one screen. There is a *Preview* that shows
  the screensaver on the wall before you save.
- **Simplified Chinese**, as a community translation.
- **A font style for the board**: Classic, Rounded, Clean or Serif, plus a
  choice of typeface for Chinese text. All fonts ship with the app; nothing is
  fetched from Google.
- **Add to the shopping list by barcode**, with the camera, a photo or by
  typing the digits, looked up in your own catalogue and Open Food Facts.
- **The Weather card knows more**: today's real high and low, wind direction,
  air quality, and a moon at night. It keeps the last reading through a
  network blip.
- **The creatures react to the weather**: umbrellas in the rain, leaning into
  the wind, shivering in the frost, and snow settling on their heads.
- **Screensaver panels** can be more solid, and come in other colours than
  black.
- **Icons only in the wall bar**, so the whole bar fits on one row.
- **A *Source code* link** next to the version in Settings.
- **Settings pages keep their header in view** while you scroll.
- **More varied Unsplash photos** on the screensaver.
- **Fixes**: open screens now pick up every update, not only a new version;
  `./start.sh up` actually fetches the new version; connecting Google Calendar
  no longer fails with `redirect_uri_mismatch`; pictures from the web are kept
  on your server instead of being loaded from other sites every time; frost
  and rain are visible on a light theme; the week overview no longer misses
  events that end just after midnight; and a few layout fixes on designed Home
  screens and the screensaver.

The [changelog](https://github.com/svenger87/tiedenwerk/blob/main/CHANGELOG.md)
has the full list.

## Thank you

- **leigao84** translated the whole app into Simplified Chinese, built the font
  picker, made the screensaver panels adjustable in opacity and colour, gave
  the weather strip its edge on dark backgrounds, and pinned Home at the top of
  the navigation settings.
- **jorge castillo** (jorgecastillodp) taught the creatures on Home to react to
  the weather.

And thank you to everyone who reported a bug, tested a release candidate, or
said what they thought of the new name in #501.

---

## Kurz auf Deutsch

**Kinboard heißt jetzt Tiedenwerk.** Gleiche App, neuer Name: Inzwischen gibt
es rund ein Dutzend andere Projekte namens Kinboard, und die Verwechslungen
hatten schon begonnen. Die ganze Geschichte steht in Diskussion #501.
*Tied* ist Plattdeutsch für Zeit, *Tieden* sind Zeiten, so spricht man im
Emsland, wo das Projekt herkommt; *Werk* wie im Uhrwerk. Tiedenwerk ist also
das, was die Zeiten einer Familie am Laufen hält. **Es geht nichts kaputt**: Daten, Geräte, Fotos, Kalender
und Einstellungen bleiben, niemand muss sich neu anmelden. Wer unsere
Compose-Dateien oder das Diun-Update nutzt, muss nichts tun. Mit eigener
Compose-Datei reicht eine Zeile: `ghcr.io/svenger87/kinboard` wird zu
`ghcr.io/svenger87/tiedenwerk`. Der alte Image-Name und die `KINBOARD_*`-
Einstellungen funktionieren bis 2.0 weiter, Kalender-IDs bleiben gleich. Die
Home-Assistant-Integration übernimmt eine bestehende Einrichtung mit einem Klick;
ihre Entitäten heißen danach `tiedenwerk_…`. Neu ist ab dieser Version die Lizenz
**AGPL-3.0**: Selbst hosten bleibt kostenlos und unverändert; wer Kopien
weitergibt oder eine veränderte Fassung als Dienst für andere betreibt, muss
den Quellcode dazu anbieten.
Ältere Versionen behalten MIT bzw. PolyForm, eine kommerzielle Lizenz gibt es
auf Anfrage. Dazu kommen ein selbst gestaltbarer Startbildschirm,
vereinfachtes Chinesisch, Schriftstile, Barcodes auf der Einkaufsliste und
viele Korrekturen. Danke an leigao84 und jorge castillo!
