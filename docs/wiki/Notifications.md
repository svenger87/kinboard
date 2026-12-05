# Notifications

Tiedenwerk supports **web push notifications** — every device that opts in gets push messages for shopping-list changes, todo deadlines, calendar reminders, and birthday reminders.

## Requirements (read this first)

Web push has hard browser-level requirements. If any of these aren't met, the Settings → Notifications toggle won't work and you'll usually get *no* error in the UI — just silence.

- **HTTPS or `http://localhost`.** The Service Worker API and Push API only work in a [secure context](https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts). On a plain-HTTP LAN deployment (`http://192.168.x.x:3001`), browsers refuse to register the service worker that delivers push messages, and the PWA install prompt also won't fire. The exception `http://localhost` is a developer convenience — only the *same machine* qualifies, not phones on the LAN. To enable push on a self-host, put an `https://` address in front of Tiedenwerk: [HTTPS](HTTPS) has the ways, shortest first (Tailscale on Unraid is one switch).
- **A modern browser.** Push API + Service Workers: Chrome 50+, Edge 17+, Firefox 44+, Safari 16.4+ (iOS 16.4+, macOS 13+ Ventura). Older Safari simply has no Push API surface — the toggle will be greyed out.
- **iOS additionally requires the PWA to be installed via Add-to-Home-Screen.** Apple delivers web push *only* to home-screen-installed PWAs, not to plain Safari tabs. Subscribing from regular Safari appears to succeed but the subscription is silently dropped — you'll never receive a push. The install flow is in the [iOS section below](#ios-safari).
- **VAPID keys must be set on the server.** Generated automatically: a one-file install's `tiedenwerk-init` keeps them in its config folder; a git install's `setup.sh` makes them with the Tiedenwerk image (`docker run`, no Node.js needed since 1.52; `npx web-push` only when Docker can't be reached) and writes them to `webapp/docker/.env` as `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`. If `setup.sh` could use neither, the keys are empty, push stays disabled and setup's last lines say why — make `docker info` work for your user, then run `./setup.sh` again (not `--force`, which would make new passwords too).

The Notifications settings page in the app **detects the first three at runtime** and surfaces a hint card explaining the missing requirement instead of an inert toggle. Server-side VAPID readiness shows up in `/api/notifications/configured`.

## TL;DR — getting notifications working on a phone

1. **Install Tiedenwerk as a PWA** (Add-to-Home-Screen). On iOS this is **mandatory** — Apple won't deliver web push to plain Safari, only to installed PWAs. On Android it's recommended for reliability.
2. **Open Tiedenwerk via the home-screen icon** (not the browser bookmark).
3. Go to **Settings → Notifications**.
4. Tap **Subscribe**. Allow the permission prompt the first time.
5. Pick which event types you want pushed (shopping items, task assignments, daily todo digest).
6. (Optional) Set your quiet hours.
7. Tap **Send test** to verify a notification reaches your device.

If step 4 doesn't show the prompt, see [Troubleshooting](#troubleshooting) below.

> **Two PWAs available.** Tiedenwerk ships *two* installable PWAs that share the same backend: the **main Tiedenwerk PWA** (full app) and a **shopping-only PWA** scoped to the shopping list. Push subscriptions are per-origin, so both PWAs share the same notification permission and can receive any notification type. Pick whichever install fits your phone usage. See [Shopping-only PWA](#shopping-only-pwa-separate-install) below.

<img src="images/settings-notifications.png" alt="Settings — notifications: subscription toggle, per-event preferences and quiet hours" width="420"/>

## What you can subscribe to

Per-device, in **Settings → Notifications**:

- **Shopping list — new items** ("someone added milk to the list")
- **Shopping list — reminders** ("you have 12 items still to buy")
- **Tasks — new tasks** ("Mom assigned a task to you")
- **Tasks — daily reminder** (8:00 AM digest of today's pending tasks)
- **Calendar reminders** — a heads-up before an upcoming event
- **Birthday reminders** — see [Birthday reminders](#birthday-reminders) below
- **Reward requests** — on a parent's phone, "Mia would like 🎮 An hour of Minecraft (50 ⭐)", opening the requests in Settings → Creatures & rewards; on a child's own device, the answer to their request. See [Creatures & rewards](Creatures-and-Rewards#asking-from-home-assistant-or-an-assistant)

Plus **Quiet hours** — a daily window during which no push is delivered (you still get the badge in-app the next morning).

## Birthday reminders

Per-device toggle in **Settings → Notifications**. When enabled, Tiedenwerk sends a push notification ahead of each tracked birthday, timed by a **per-birthday lead time** (the "notify N days before" field on the birthday entry itself, not a single global setting) — so you can get a week's notice for a birthday that needs gift shopping and a same-day nudge for one that doesn't. It arrives at about 07:00 in the family's time zone (Settings → Language). Respects quiet hours like every other push type. See [Birthdays → Reminders](Birthdays#reminders).

## Installing as a PWA

The **PWA install** is what makes Tiedenwerk feel like a native app on phones — and it's required for push to work on iOS. Per platform:

### iOS (Safari)

1. Open Tiedenwerk in Safari (not Chrome — iOS Chrome is just a Safari skin and won't install)
2. Tap the **Share** button (square with up-arrow)
3. Scroll down, tap **Add to Home Screen**
4. Confirm — an icon now lives on your home screen
5. Open Tiedenwerk from that icon (not from Safari) — it launches in standalone mode without the URL bar
6. Push subscriptions made in this standalone mode work; subscriptions made in plain Safari are silently dropped by iOS

### Android (Chrome / Edge / Firefox)

1. Open Tiedenwerk in the browser
2. Browser usually offers an **Install app** prompt automatically — tap it
3. Or go to the browser menu → **Install app** / **Add to Home screen**
4. Confirm — icon lands on home screen
5. Push works from either the PWA or the regular browser tab on Android, but the PWA is more reliable when the browser is closed

### Desktop (Chrome / Edge)

1. Look for the install icon in the address bar (a small monitor with a down-arrow)
2. Click it → **Install**
3. The app gets its own desktop icon + opens in a chromeless window
4. Push works either way on desktop

The kiosk install on the [Mele 4C](Kiosk-Windows-11-Mele-4C) is also a Chrome PWA install — but the kiosk doesn't typically use push (it shows everything live anyway). On a PC, the [desktop app](#desktop-app) shows notifications without a browser.

### Shopping-only PWA (separate install)

Tiedenwerk also ships a **dedicated shopping-only PWA**, installed separately from the main app and scoped to just the shopping list — the two coexist on the same device. For what it gives you, the install steps (iOS/Android), and the full comparison table, see [Shopping → Standalone shopping-list PWA](Shopping#standalone-shopping-list-pwa).

**Notifications inside the shopping PWA:** because both PWAs share the same origin, push permission is per-origin — toggle Settings → Notifications inside *either* PWA and the subscription works for both. If you have only the shopping PWA installed and the main PWA isn't installed at all, push still works fine via the shopping PWA's service worker.

## Desktop app

In the [desktop app](Desktop-App) on Windows, Linux or a Mac, notifications
appear as the computer's own notifications, and none of the requirements
above apply: no https, no install, no browser permission. Only push must be
configured on the server (the VAPID keys every install generates).

1. In the app, open **Settings → Notifications**.
2. Switch on **Notifications on this computer**. On a Mac, macOS asks once
   whether Tiedenwerk may send notifications: choose **Allow**.
3. Pick the events and quiet hours as on a phone, and try **Send test**.

The same rules apply as for a phone: the same event switches, quiet hours,
birthday lead times, and pushes meant for one person (a reward request goes
to the parents' devices, the answer to the child's own). Each computer
switches on for itself, and gets each notification once. A click brings the
window to the front and opens the page the notification is about.

**With the window closed.** On Windows, closing the window keeps Tiedenwerk
running in the notification area (the icon by the clock), so notifications
still arrive; quit from that icon's menu. On a Mac it stays in the Dock;
quit with Cmd+Q. On Linux, notifications arrive while the window is open or
minimised, and closing it quits. With notifications off, closing quits
everywhere.

**Wall screens** show everything live, so they get no notifications unless
you switch them on for that screen. Windows may hold toasts back over a
fullscreen app (Focus Assist); the wall screen's own banner shows them
anyway (see [Looking them up later](#looking-them-up-later)).

**Not arriving?** On Windows, check *Settings → System → Notifications* for
Tiedenwerk (the installer's Start menu entry is what Windows knows it by; a
copied `.exe` without the installer shows nothing). On Linux, a desktop
needs a notification service (GNOME, KDE and most others have one; a bare
Cage kiosk has none). On a Mac, *System Settings → Notifications →
Tiedenwerk* must allow them; if you said no to macOS's question, Settings in
the app says so and switches back off: allow them there, then switch on
again. If Settings says *this build of the app can't show notifications on a
Mac yet*, macOS refuses notifications for this build of the app altogether
(it isn't signed with an Apple certificate); until a build that can, open
Tiedenwerk in Safari or Chrome on the Mac and switch on notifications there,
as web push (see the requirements above). The app's log (**Ctrl+,** or
**Cmd+,** → **Copy log**) has a `notification` line for each one it was
given, and on a Mac a `notifications-authorization` line with macOS's
answer.

## Looking them up later

Every device keeps what was sent to it for **14 days**: the same
notifications its phone or computer showed, in the order they came,
including the ones it missed (a phone that was off, a push service that was
down). Each device sees only its own: not another device's of the family,
and nothing a notification wasn't sent to it for.

**On a phone or a computer** there's a **bell** in the navigation bar: on a
phone between Shopping and More, on a wider screen at the end of the bar.
Its number is how many are unread. Tap it for the list; tap one to open the
page it's about (that marks it read), or **Mark all read**.

**On a wall screen** there's no bell, so children have nothing to poke.
Instead:

- **A banner** on Home when a notification for the screen arrives, for 20
  seconds; tap it to open the page, or close it. If it arrives while the
  screensaver is up, the banner waits until someone wakes the screen (for an
  hour at most). Nothing at night: in the screen's night window (its display
  rules in Settings → Devices, by default the family's bedtime) no banner
  shows unless the night is set to *as by day*. This is also how a wall
  screen running the desktop app fullscreen shows a notification Windows
  holds back.
- **A Notifications widget**, if you want one: add it in the layout designer
  (Settings → Layouts) or, on today's Home, in Settings → Widgets (off until
  you switch it on). It lists the screen's notifications, unread ones marked;
  a tap opens the page. It has no "mark all read": one child's tap shouldn't
  hide from everyone else what nobody has looked at.

A wall screen only gets what you switched on for it (Settings →
Notifications on that screen), and what's meant for one person never goes
there: reward requests go to the parents' devices, the answer to the child's
own.

Not kept: **Send test**, and anything a device didn't get because of its
quiet hours or its event switches.

## How push works (the boring bits)

Web Push uses the [VAPID](https://datatracker.ietf.org/doc/html/rfc8292) protocol:

- The browser registers with the push service (Apple / Google / Mozilla)
- It returns an opaque endpoint URL the server can POST to
- Tiedenwerk signs each push payload with the VAPID private key; the push service verifies and delivers
- The browser's service worker shows the notification, with sound, vibration, badge, etc.

VAPID keys are generated once per Tiedenwerk instance via `setup.sh`:

```
NEXT_PUBLIC_VAPID_PUBLIC_KEY=<generated>
VAPID_PUBLIC_KEY=<same>
VAPID_PRIVATE_KEY=<generated>
VAPID_SUBJECT=mailto:admin@example.com
```

If you regenerate the keys, every existing subscription becomes invalid and users have to re-toggle the push subscription on each device.

## Server-side cron

Reminders that aren't event-triggered (the daily todo digest at 08:00 UTC, calendar reminders, birthday reminders) and the push queue itself run on a schedule. Every scheduled job is listed once, with its schedule, in `webapp/src/lib/schedule/jobs.ts`. Who runs them depends on the install:

- **A git install** (`webapp/docker/docker-compose.yml`): the `cron` container (ofelia), from the `ofelia.job-exec.*` labels on the webapp container in that file:

  ```yaml
  ofelia.job-exec.todo-reminders.schedule: "0 0 8 * * *"        # daily at 08:00 UTC
  ofelia.job-exec.todo-reminders.command: "/usr/local/bin/todo-reminders"
  ofelia.job-exec.process-notifications.schedule: "@every 30s"
  ofelia.job-exec.process-notifications.command: "/usr/local/bin/process-notifications"
  ```

- **A one-file install** (`compose.yml`) **and the all-in-one image**: the webapp runs the same jobs itself (`TIEDENWERK_SCHEDULER=internal`); there is no `cron` container.

Fixed times are UTC in both, whatever `TZ` says. The birthday (07:00 UTC) and meal-prep (18:00 UTC) jobs then queue each family's reminder for 07:00 and 18:00 on the family's own clock, in the time zone set under Settings → Language (the server's when none is set), and about the family's own today and tomorrow. Each job calls its `/api/cron/*` route, which only answers a request carrying the install's `CRON_SECRET` (`Authorization: Bearer …`), so nothing outside the install can set one off.

## iOS quirks (recap)

iOS supports web push **only** for installed PWAs (Apple's restriction, not ours). Subscriptions made in plain Safari are silently dropped by iOS. The `ShoppingInstallPrompt` component nudges iOS users toward the dedicated [Shopping-only PWA](#shopping-only-pwa-separate-install) install when they hit the shopping page; either PWA install satisfies iOS's "must be standalone" requirement and unlocks push.

Full step-by-step in [Installing as a PWA → iOS (Safari)](#ios-safari) above.

## Quiet hours

Per-device quiet window. Quiet-hours-mode suppresses push delivery during the window — there's no queue-and-summarize-afterward behavior; you just don't get a digest at the end. Anything that happened during quiet hours is still visible in-app as normal (badges, lists) the next time you open Tiedenwerk.

## Testing

In `Settings → Notifications`, click **Send test** when subscribed. The webapp posts a test message via `/api/notifications/test` and you should get a "Test notification" pop on the device within ~5 seconds.

There's also a stand-alone Tkinter GUI in `tools/notification-tester.py` for end-to-end debugging. It connects to your Tiedenwerk URL, lists subscribed devices, lets you fire arbitrary push payloads. Useful when developing new notification types.

## Disabling notifications globally

Just don't set `VAPID_*` keys in `.env`. The webapp detects missing keys and hides the Notifications settings page.

For per-family disable: each user toggles their own subscription off. There's no admin override.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| **"Not supported"** banner | Browser doesn't support Web Push (older Safari without PWA, some lockdown browsers). Try Chrome / Edge / Firefox. |
| **"Notifications blocked"** | User denied the browser permission prompt. Reset via browser site settings. |
| **Test notification doesn't arrive** | VAPID subject doesn't match the URL Tiedenwerk runs on, OR endpoints are unreachable from the host. Check webapp logs. |
| **Notifications work in browser but not in iOS PWA** | iOS requires the **standalone display mode** to be in `manifest.json`. Tiedenwerk's manifest is correct; verify the PWA was actually installed via Add-to-Home-Screen and not just bookmarked. |
| **Daily reminder fires twice** | The `cron` container restarted while a job was running. Idempotency is best-effort; fix is to investigate why cron restarted. |

## Related

- [Architecture](Architecture#database-schema) — `push_subscriptions` and `notification_preferences` tables
- [Quick-start](Quick-start) — `setup.sh` is what generates VAPID keys for you
- [Birthdays](Birthdays) — where the per-birthday lead time is set
- See [`webapp/src/lib/push-sender.ts`](https://github.com/svenger87/tiedenwerk/blob/main/webapp/src/lib/push-sender.ts) for the server-side push code
