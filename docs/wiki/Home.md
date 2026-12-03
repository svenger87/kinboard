<img src="images/tiedenwerk-app-banner.png" alt="Tiedenwerk" width="800"/>

> A self-hosted family dashboard for the kitchen wall. Calendar, weather, photos, shopping list, smart-home — one screen, every device, real-time sync.

![Tiedenwerk dashboard — kitchen-kiosk portrait view](images/dashboard-portrait.png)

<sub>Tiedenwerk was called Kinboard until December 2026.</sub>

Tiedenwerk runs on your hardware, in your house. No cloud account, no telemetry, no subscription. The kitchen-wall display, your phone, the kids' tablets — they all show the same family state, kept in sync live by a backend that runs on your own machine.

### It's on your phone too

The wall display is the point, but you're not always in front of it. The whole app is responsive and installs as a PWA, pairing to the same family with the same join code. Add something to the shopping list in the supermarket and it's on the kitchen wall before you get home; push notifications reach you when you're out.

<table>
  <tr>
    <td align="center"><img src="images/mobile/shopping-list-mixed.png" alt="Shopping list on a phone" width="190"/><br/><sub><b>Shopping list</b></sub></td>
    <td align="center"><img src="images/mobile/settings-notifications.png" alt="Notification settings on a phone" width="190"/><br/><sub><b>Notifications</b></sub></td>
    <td align="center"><img src="images/mobile/calendar-month-view.png" alt="Calendar on a phone" width="190"/><br/><sub><b>Calendar</b></sub></td>
    <td align="center"><img src="images/mobile/dashboard-portrait.png" alt="Dashboard on a phone" width="190"/><br/><sub><b>Dashboard</b></sub></td>
  </tr>
</table>

See [Notifications](Notifications) for the push setup and [Shopping](Shopping) for the offline-capable list.

For quick interactions on the wall, see [Timers](Timers), [Messages](Messages),
and [Media players](Media-Players).

## Start here

1. **[Quick-start](Quick-start)** — bring up the stack with one Docker command, create your first family, add devices
   - **[Compose-UIs](Compose-UIs)** — install and update from OpenMediaVault, Portainer, Unraid or Dockge with one file
2. **[Self-hosting](Self-hosting)** — deeper deployment guide (Traefik, override files, backups)

## Pick the integrations you actually use

Tiedenwerk's integrations are all opt-in and configured per-family in the in-app `/settings` UI — see the [README's integrations table](https://github.com/svenger87/tiedenwerk#integrations) for the full list, or jump straight to a page: [Google-Calendar](Google-Calendar), [Home-Assistant](Home-Assistant), [Photos](Photos) (Immich, a DLNA server, or an iCloud Shared Album), [Bring](Bring), [OpenWeatherMap](OpenWeatherMap), [Cameras](Cameras).

## AI assistants

Claude, ChatGPT and other MCP clients can read the family's day, keep its lists and, within limits you set, control the home — anything that opens the house, and every pocket-money booking, waits for someone to allow it on a Tiedenwerk screen with the settings PIN. Start at **[AI-Assistants](AI-Assistants)**; then [Connecting](AI-Assistants-Connecting), [What they can do](AI-Assistants-Capabilities), [Permissions and safety](AI-Assistants-Permissions-and-Safety), [Troubleshooting](AI-Assistants-Troubleshooting) and, for operators, [Self-hosting notes](AI-Assistants-Self-Hosting).

## Desktop app and wall screens

The reference deployment is a wall-mounted touchscreen running the Tiedenwerk desktop app:

- **[Desktop-App](Desktop-App)** — the app for Windows, Linux and Mac: install, connect, updates, troubleshooting
- **[Wall-Screen](Wall-Screen)** — turning a PC into a wall screen: kiosk mode, the display at night and by day, the radar
- **[Reference-Build](Reference-Build)** — full hardware BOM (touchscreen, mini PC, oak frame), vendor links, photos, assembly notes
- **[Presence-Sensor](Presence-Sensor)** — optional LD2410 radar presence sensor for screen-on/off automation
- Hand-built kiosks without the app, in a browser: **[Windows 11](Kiosk-Windows-11-Mele-4C)**, **[Linux](Kiosk-Linux-Guidance)**, **[Raspberry Pi](Wall-Screen#raspberry-pi-in-the-browser)**

## Ops

- **[Security-and-Threat-Model](Security-and-Threat-Model)** — what Tiedenwerk expects of your network and what it doesn't
- **[Architecture](Architecture#database-schema)** — tables, row-level security, migration story
- **[Notifications](Notifications)** — web push setup, server-side cron, quiet hours
- **[Themes](Themes)** — monthly themes, EN/DE/FR
- **[Troubleshooting](Troubleshooting)** — common breakages and fixes

## Status

Tiedenwerk is single-maintainer, free to self-host, and supported on best-effort. It is licensed under the [GNU AGPL 3.0](https://github.com/svenger87/tiedenwerk/blob/main/LICENSE): run it and change it as you like; if you offer a modified version to others, including as a hosted service, you publish your changes under the AGPL too. Earlier releases keep their original licences (MIT up to v1.12.1-rc.3, PolyForm Noncommercial after that), and a commercial license is available on request. Bug reports and PRs welcome — see [`CONTRIBUTING.md`](https://github.com/svenger87/tiedenwerk/blob/main/CONTRIBUTING.md). Security issues to **security@tiedenwerk.com** (see [Security-and-Threat-Model](Security-and-Threat-Model)).

If Tiedenwerk is useful to your family and you'd like to help keep it healthy: [GitHub Sponsors](https://github.com/sponsors/svenger87) (recurring) or [Buy Me a Coffee](https://buymeacoffee.com/sven.7687) (one-time tip).
