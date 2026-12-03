# RFC-026 — A notification area: look up what was sent, on phones and carefully on wall screens

| | |
|---|---|
| **Status** | Proposed 2026-12-01; built in #643 and shipped in 1.51.0 (issue #626). A recommendation: the owner can overturn any choice in §8 |
| **Date** | 2026-12-01 |
| **Depends on** | The notification pipeline (`lib/push-sender.ts`, `push_subscriptions`, `notification_preferences`), RFC-025 §14 (the desktop app's outbox), RFC-022 (designed Home, its notices strip §3.4, its widgets), RFC-021 and RFC-025 §7.2 (the night and the display rules) |
| **Issue** | #626 |

## 1. Why

A notification is sent and then gone. A web push is shown by the phone and
forgotten; the desktop app's outbox hands a notification out once and keeps
it an hour at most (RFC-025 §14.1). One missed on a phone, or never seen on a
wall screen, can't be looked up afterwards.

On a wall screen it is easier still to miss. Windows shows no toasts over a
fullscreen app: the desktop app in kiosk mode receives the notification (its
log says `notification`), hands it to Windows, and nobody sees anything.

## 2. What is kept

**What the pipeline decided to send, per device.** Every sender ends in
`sendPushToMultiple`, after it has applied the family, the person a push is
for, each device's switch for that kind of push and its quiet hours. There,
after `oneTargetPerDevice`, the server writes **one row per device the
notification goes to**, web push and desktop app alike, before it delivers.

- **Recorded whether delivery worked or not.** A push service that is down,
  an expired subscription, a PC that is off: the area is where you look for
  what you missed, so a failed delivery belongs in it most of all.
- **Not recorded:** *Send test* (it goes to one device through
  `sendPushNotification`, and is not news), and anything the pipeline did not
  send: a device in its quiet hours, one whose switch for the kind is off, one
  a push was not for. The area never second-guesses the pipeline.
- **A record that fails never stops the delivery.** It is logged, and the
  notification goes out as before.

**Storage:** `public.device_notifications` (migration 104): `family_id`,
`device_id`, `title`, `body`, `url` (a path on the server, as the desktop
outbox stores it), `tag`, `created_at`, `read_at`. A removed device takes its
rows along; a deleted family too.

**Retention: 14 days.** The notification processor, which already sweeps old
queue rows, removes older ones every six hours. Long enough to look up last
weekend's reminder, short enough that the table stays small: a busy family
sends a few dozen a day to each device.

**Read state:** `read_at`, per row. A row is read when someone opens it, or
when someone says "mark all read" on a personal device (§4). Seeing it in a
list or a banner does not read it.

## 3. Who sees what

- **A device sees its own rows, and only those.** Row-level security keys
  every row on the family *and* the device in the request's token
  (`public.current_device_id()`, from the `device_id` claim every session's
  token already carries). Another device of the same family reads none; a
  device of another family reads none.
- **Person targeting holds by construction.** A row exists only where the
  pipeline sent the notification. Today the pipeline sends reward requests
  only to devices that don't belong to a child and aren't wall screens, and a
  reward decision only to the child's own device, never a wall screen
  (`lib/notifications/rewards.ts`). Every other kind (shopping, tasks,
  calendar reminders, birthdays, meal prep, family messages, an assistant's
  request) goes to every device of the family whose switch is on, wall
  screens included: those are meant for the family. So a child's notification
  never shows on the shared wall unless the pipeline sent it to that wall.
- **A wall screen gets notifications only if they are switched on for it.**
  RFC-025 §14.3 already decided this: the switch is per device and off until
  someone turns it on. A wall screen with notifications off has an empty area;
  its widget says so (§5.2).

## 4. Personal devices: a bell

Tiedenwerk has no header bar across the top: on every page the navigation bar
at the bottom is the app's chrome. The bell lives there.

- **On a phone**, the bottom bar gets a bell between Shopping and More, with
  the unread count on it.
- **On a wider screen**, the bell sits at the end of the navigation bar,
  beside the light/dark switch.
- **Tapping it** opens a sheet: this device's notifications of the last 14
  days, newest first, unread ones marked, each with its time ("5 min ago",
  "yesterday 18:30"). Tapping one marks it read and opens its page. **Mark all
  read** at the top.
- **Not on a wall screen** (`is_kiosk`): there is no bell for children to
  poke. A device whose notifications are off still has the bell; the sheet
  says how to switch them on.

## 5. Wall screens and other fullscreen devices

Three options were weighed. The recommendation takes two of them.

### 5.1 A short banner on arrival: yes

When a notification for this screen arrives while the screen is awake, a
banner says so for **20 seconds** and leaves by itself.

- **Where:** in the notices strip of a designed Home (RFC-022 §3.4), which
  exists for exactly this: notices that come, leave by themselves, and must
  not move the family's layout. On today's Home, in the same place as the
  other notices (above the widgets). Only on Home, where a wall screen is
  almost always (it finds its own way home).
- **What:** the bell, the title and the first line of the text; "+2 more"
  when several arrive at once. A tap opens the page (and marks it read); a
  close button lets it go at once.
- **Only on wall screens.** A phone or a PC already shows the system
  notification; a banner there would say it twice.
- **How the page learns of it:** the new row is announced on the change feed
  like every other table (migration 104 adds the trigger); the screen refetches
  its own rows through its own token and shows what is new since the page
  loaded. Nothing of the notification travels on the feed: only that a row of
  this family changed, as for every table.
- **This is also the fix for the missing pop-up over fullscreen.** The
  desktop app in kiosk mode keeps handing the notification to the operating
  system as before; the page shows it whether Windows does or not. A bridge
  method for the app to hand it to the page was considered and not needed:
  the page knows at the same moment from the record, the same path works for
  a browser kiosk, and the app needs no new build.

### 5.2 A "Notifications" widget: yes, opt-in

A card a family can place, like any other: in a designed layout (a list
widget, RFC-022 §3.1) and on today's Home (Settings → Widgets, **off by
default**).

- This screen's notifications of the last 14 days, newest first, as many as
  fit, then "+n". Unread ones are marked; the title carries the unread count.
- A tap opens the page and marks it read. **No "mark all read" on the card:**
  a wall screen is everyone's, and one child's tap should not hide from the
  others what nobody has looked at.
- With notifications off for the screen, it says so and where to switch them
  on.
- This is the "look up" half on a wall: the family decides whether and where
  it goes, so nothing appears on a layout that nobody put there.

### 5.3 A quiet counter in the notices strip or the attention panel: no

- **The notices strip must be empty on a quiet day.** RFC-022 §3.4 lets in
  only notices that leave by themselves, because the strip lies over the top
  of the layout (usually its clock). A counter that stays until someone reads
  everything would cover the clock for good on a screen where nobody ever
  does.
- **The attention panel is the family's,** worked out on the server from the
  family's data and the same on every screen. Notifications are one
  device's. Mixing them would make "needs attention" mean two things.

### 5.4 The rules on a wall

- **Quiet hours:** the pipeline sends nothing to a device in its quiet hours,
  so nothing is recorded and nothing shows.
- **The display schedule — screen off, nothing shown.** No banner while the
  page is hidden or in the screen's night window (RFC-025 §7.2: the family's
  bedtime or the screen's own times) unless its night is set to "as by day".
  A notification never wakes the screen and never holds the screensaver off
  (a family message does that; a notification is less).
- **Waiting for someone.** A notification usually arrives when nobody is at
  the wall, behind the screensaver. Its banner waits, and shows when someone
  wakes the screen, if it is still unread and less than an hour old (the
  same hour the desktop outbox and a push service keep a notification).
  Older, it is not replayed: the row waits in the widget.
- **The PIN lock:** a tap opens the notification's page and nothing more. A
  page behind the Settings PIN still asks for it; nothing in the area changes
  a setting or approves anything.
- **Nothing laid over a designed layout** but the banner, in the strip that
  exists for it, for 20 seconds. No bell, no badge, no counter.

## 6. Security

- **Row-level security** on `public.device_notifications`: the browser roles
  may `SELECT` rows where `family_id = current_family_id()` and
  `device_id = current_device_id()`, and `UPDATE` only `read_at`, only on those
  rows. No `INSERT` or `DELETE`: only the server writes (the service role, as
  the pipeline already is). The bare anon key reads nothing. The RLS matrix
  (RFC-024 §6.5) covers the table; a database spec proves that a device can't
  read or mark another device's rows, nor another family's, and goes red when
  the device clause is taken out of the policy.
- **`current_device_id()`** reads the `device_id` claim, returns NULL for
  anything that isn't a UUID, and is checked against the family by the
  policy's `family_id` clause. Tokens are signed by the server from the device
  session (`/api/session/token`); a token without the claim reads nothing.
- **What the device boundary does not cover.** It holds against another
  family and against anything the app offers a family member. It is no
  stronger than device sessions themselves: a device's session can be
  resumed with its id and hardware id, and both can be read by any device of
  the same family. So a family member who sets out to impersonate another of
  the family's devices can read that device's notifications. That is a
  property of device sessions since before this RFC, not of the area; closing
  it (hardware ids out of the browser's reach, or a resume that needs more
  than them) is its own change.
- **No new scope, no Integration API, no MCP tool.** The area is a device's
  own; an assistant has no device. (Memory: new assistant features reuse an
  existing scope; here there is none to add.)
- **What is stored is what was sent:** title, text and path, cut to the
  outbox's sizes, the path checked to be one of the server's own. Nothing
  more than the push itself carried.

## 7. What changes

- Migration `104_device_notifications.sql`: the table, `current_device_id()`,
  the policies and grants, the change-feed trigger. Additive: an older image
  never writes it and never reads it.
- `lib/notifications/inbox.ts`: the record (cut sizes, safe path, one row per
  device) and the sweep; `sendPushToMultiple` records before it delivers.
- The bell (`components/notifications/`), the banner, the widget for both
  Homes, translations in English, German, French and Chinese; the wiki's
  Notifications page.

## 8. Choices the owner may want to change

1. **Banner only on wall screens, 20 seconds, only on Home.** Like every
   notice in the strip it lies over the top of a designed layout (usually the
   clock) while it shows. Could be longer, could show on every page, could
   show on personal devices too.
2. **The widget is off by default on today's Home**, and has no "mark all
   read". Could be on by default for wall screens, or offer mark-all behind
   the PIN.
3. **A wall screen gets nothing unless notifications are switched on for
   it** (RFC-025 §14.3). The alternative, recording family-wide kinds for every
   wall screen whether or not it has a delivery target, would show things the
   family never chose to send there.
4. **The bell is in the bottom bar**, as a fifth tab on a phone. Could live in
   each page's header instead, or only in the More sheet.
5. **14 days, read only by opening.** Could be 7 or 30; the banner could count
   as read.

## 9. Not in this RFC

- Clicking a system notification (web push or desktop) does not mark its row
  read: the push payload is the same for every device, so it can't name the
  row. The next look at the list shows it unread.
- Notifications shown by a browser that was offline, or replayed by a push
  service later, are not reconciled with the record.
- No per-person area across devices: a parent's phone and laptop each have
  their own.
