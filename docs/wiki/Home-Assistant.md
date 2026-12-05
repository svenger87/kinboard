# Home Assistant

Tiedenwerk talks to Home Assistant via its REST + WebSocket API to display entities, run room-based dashboards, and power the energy widget.

![Home automation — room tabs with live entity cards](images/home-automation-rooms.png)

## What it does

- Browse all your HA entities, group them into Tiedenwerk "Rooms" + "Dashboards"
- Real-time entity state (lights, switches, sensors, climate, covers, locks, alarms, media players, scenes, vacuums, weather, person trackers)
- Cards per entity domain with appropriate controls (slider for lights, set-point for climate, etc.)
- Dedicated **energy dashboard** wiring solar / battery / grid / home-consumption sensors → live power flow, charts, daily/weekly/monthly aggregates

## What it does not

- Doesn't replace the HA UI — it surfaces a curated, family-friendly subset
- Doesn't store entity history — that lives in HA itself, queried via REST when needed
- No automations / scripts / blueprints UI

## Setup

### 1. Generate a long-lived access token in HA

In Home Assistant: your profile (bottom-left avatar) → **Long-Lived Access Tokens** → **Create Token**. Name it `tiedenwerk` and copy the token — you only see it once.

### 2. Connect from Tiedenwerk

1. Open Settings → Home Assistant
2. **Home Assistant URL** — the URL your browser uses to reach HA. If both Tiedenwerk and HA are on the same LAN: `http://<ha-ip>:8123`. If HA is behind your reverse proxy: `https://homeassistant.example.com`.
3. **Long-Lived Access Token** — paste the value
4. Click **Connect**. The app verifies the URL + token, then saves.

<img src="images/settings-homeassistant.png" alt="Settings — Home Assistant: connection status, dashboards and entity browser" width="420"/>

### 3. Configure dashboards

A **dashboard** is a curated grid of entity cards. Tiedenwerk auto-creates a default one on first connect. To customize:

- Settings → Home Assistant → **Add** (next to the dashboard selector)
- Browse / search HA entities; tap to add. Each card uses the appropriate domain control.
- Reorder by dragging the grip handle.

### 4. Configure rooms

Rooms group entities for the touch-friendly room view at `/home-automation`:

- Settings → Home Assistant → **Manage** (next to Rooms)
- Create a room (name + icon + optional color)
- Tap **Add entities** on each room card and pick the relevant lights / switches / sensors

<img src="images/settings-homeassistant-rooms.png" alt="Settings — Home Assistant rooms: room tabs with assigned entities" width="420"/>

### 5. Optional: configure the energy dashboard

If you have solar / battery / grid sensors in HA, Tiedenwerk can render a live energy-flow diagram + 24h / 7d / 30d / 1y charts:

- Settings → Home Assistant → **Configure** (next to Energy)
- Map your power-W and energy-kWh sensors to the slots: Solar, Battery (charge/discharge), Grid (import/export), Home consumption
- Set tariffs per kWh for cost calculations
- Toggle **Show on screensaver** if you want the screensaver to surface live solar production

![Energy dashboard — live flow diagram + power chart + battery insights](images/energy-flow-diagram.png)

The energy backend uses HA's `/api/history/period` and `/api/statistics` endpoints; all aggregation happens in Tiedenwerk, not in HA.

## Home Assistant dashboards as tabs

Any of your Home Assistant dashboards can be a tab on Home Automation, beside the devices. Home Assistant draws it, so custom cards, themes and cameras look and work as they do in Home Assistant itself.

It takes three things, and the first two happen in Home Assistant:

1. **Let Tiedenwerk show Home Assistant.** Out of the box Home Assistant refuses to be shown inside another page (the `X-Frame-Options` header, against clickjacking), and the tab stays blank or says the address refused to connect. Either:
   - in Home Assistant, **Settings → System → Network**, turn off **Send X-Frame-Options**. Saving restarts Home Assistant, and any site could then show your Home Assistant inside itself; or
   - behind a reverse proxy, let only Tiedenwerk through: remove `X-Frame-Options` from Home Assistant's responses and send `Content-Security-Policy: frame-ancestors https://tiedenwerk.example` instead. With Traefik, a middleware on Home Assistant's router:
     ```yaml
     http:
       middlewares:
         ha-frame-tiedenwerk:
           headers:
             customResponseHeaders:
               X-Frame-Options: ""
             contentSecurityPolicy: "frame-ancestors 'self' https://tiedenwerk.example"
     ```
2. **A sign-in for the wall display.** Tiedenwerk never signs in to Home Assistant for you: Home Assistant's own sign-in page shows inside the tab the first time. Give the display a user of its own (**Settings → People → Add person**, **Allow login** on, **Administrator** off), open the tab on the display and sign in with **Keep me logged in**. Dashboards that need an administrator won't open for it; the picker marks them "admins only". Signing the display in by its address (`trusted_networks`) works too, but behind a reverse proxy Home Assistant sees the proxy's address, and a mistake there lets in everyone who comes through it.
3. **Pick the dashboards** in Settings → Home Assistant → **Home Assistant dashboards** → **Manage**. The tabs come in the order shown there, and each display comes back to the tab it was on. Every tab can be renamed there, including the first one, with your rooms and devices.
4. **Optional: an entry in the navigation.** On the same page, *Show in the navigation* gives a dashboard its own menu entry, after Home automation, that opens it full page (`/ha/<id>`). Pick an icon for it from the set (power, sun, battery, heating, camera, garden, rooms and more), or leave it on the dashboard icon. Each device can hide or move the entry under **Settings → Navigation**, like any other.

The [kiosk-mode](https://github.com/NemesisRE/kiosk-mode) card (HACS) can hide Home Assistant's sidebar and its header inside the tab. Each tab has a switch for each, both on by default; without the card they do nothing. A dashboard's own tabs (its views) are in the header, so for a dashboard with more than one view, leave the header showing.

Good to know:

- **https.** If Tiedenwerk is on `https://`, Home Assistant's address has to be too, or the browser blocks the tab. If the display reaches Home Assistant at another address than Tiedenwerk's server does (a Docker service name, say), set **Address for the browser** on the same page: an `http(s)` address without a username or password in it.
- **Its own origin.** The tab is sandboxed so that Home Assistant can't navigate the whole display away from Tiedenwerk, and that only holds while Home Assistant is on an origin of its own: a sibling subdomain (`ha.example.org` beside `tiedenwerk.example.org`) is fine; served from Tiedenwerk's own origin, it would have full access to Tiedenwerk's page.
- **One domain.** With Tiedenwerk and Home Assistant under one domain (`tiedenwerk.example.org`, `ha.example.org`) the sign-in stays. On different domains some browsers, Safari especially, may not keep a sign-in made inside another page.
- **Screensaver.** Tiedenwerk can't see taps inside a dashboard. It counts the first one, so a long stay in a dashboard tab can still bring the screensaver on.
- **Microphone and camera.** Tiedenwerk turns them off for its pages and everything shown in them, so a camera card's talk button doesn't work in a tab.

## Entity domain support

Each entity domain renders with an appropriate card — slider for lights, set-point for climate, PIN keypad for alarms, and so on. Full domain-to-card reference: [Smart-Home → Cards](Smart-Home#cards).

## Disconnecting

Settings → Home Assistant → **Disconnect**. All configured dashboards, rooms, and the energy config stay in the database (so you can reconnect later without redoing the work).

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| **"Connection failed"** | URL or token wrong, or HA's `cors_allowed_origins` rejects the origin (HA defaults are open enough for Tiedenwerk, but tighten and you'll need to add the Tiedenwerk origin). Also check mixed content (Tiedenwerk on HTTPS, HA on plain HTTP — browsers block that) and token revocation — if the HA user was deleted, the token dies with it; Settings → Home Assistant shows a **Reconnect** banner in that case, paste a fresh long-lived token. |
| **State updates lag by 30s** | Tiedenwerk uses 15 s polling for entities not on its WebSocket subscription list. If you need real-time on a specific sensor, add it to a dashboard card (those subscribe). |
| **Energy chart is blank** | Sensors not yet configured — visit `/settings/homeassistant/energy` and wire them up. Chart needs at least 24h of history. |
| **Token works in HA UI but fails here** | Long-lived tokens have a 10-year expiry; not the issue. More likely: URL must match exactly (`https://` vs `http://`, trailing slash, port). |

## Related

- [Cameras](Cameras) — cameras direct to go2rtc, bypassing HA
- [Themes](Themes) — entity-state strings localize via `homeAutomation.entityState.*`

---

# The other direction: Tiedenwerk in Home Assistant

Everything above is Tiedenwerk *reading* Home Assistant — lights, sensors and
cameras on the kitchen display.

Since **1.9.0** it also works the other way. A separate Home Assistant
integration publishes what the family has on today as Home Assistant entities,
so an automation can react to a birthday, an overdue task, or the shopping
list, and can put something on that list in return.

The integration lives in its own repository:
**[svenger87/tiedenwerk-homeassistant](https://github.com/svenger87/tiedenwerk-homeassistant)**.
Its entities, actions and events are named `tiedenwerk` (`sensor.tiedenwerk_next_birthday`, `tiedenwerk.add_shopping_item`, `tiedenwerk_task_completed`); a setup from before the rename is taken over in one step, with its entities and their history, and Home Assistant's Repairs page then lists every automation that still uses a `kinboard` name.

## Create a token

**Settings → Smart home & connections → Integration tokens → New token.** Name it (the name is only so you can
tell two apart later), tick what it may do, and copy it — **it is shown once**.
Tiedenwerk stores only a fingerprint and cannot show it again.

Nothing is granted by default and **no permission implies another**: a token
that may add shopping items cannot create tasks, and a read-only token cannot
write at all.

| Scope | Needed for |
|---|---|
| `family:read` | every sensor and the calendar — the minimum |
| `events:read` | Tiedenwerk events on the Home Assistant bus |
| `shopping:write` | the shopping to-do list |
| `tasks:write` | the task to-do list, and the `create_task` and `dismiss_attention` actions |
| `pocket_money:manage` | the `add_pocket_money` action |
| `notes:write` | creating notes |
| `announcements:write` | a camera on the wall displays (`show_camera`, below) |

`add_pocket_money` books money straight away, with no parent confirming it,
so it needs the pocket-money permission `pocket_money:manage` rather than
the tasks one. Before 1.52 it ran on `tasks:write`; a token made for that
is refused for this one action (everything else it did keeps working)
until you make a new token with `pocket_money:manage` ticked as well and
reconfigure the integration in Home Assistant with it. Only a token made by
hand can carry this permission; AI assistants are never offered it.

Every other permission on that page exists for AI assistants connected
through Tiedenwerk's built-in MCP endpoint — reading notes, writing the calendar,
the meal plan and birthdays, timers, energy, cars, controlling catalogue
devices, pocket money and more. Home Assistant needs none of them. What each
one grants is listed under
[AI assistants: permissions and safety](AI-Assistants-Permissions-and-Safety#permissions).

A token can be revoked on its own, at any time, without disturbing the others.
Revoking keeps the row so you can still see what it was and when it was last
used — which is exactly what you want to know *after* revoking something.

## What Home Assistant gets

- **Sensors** — the next appointment, whose birthday is next, which children
  have school tomorrow (nobody during school holidays, on public holidays outside the US, or at the weekend), what's for dinner today and tomorrow, open and overdue
  tasks, shopping items, and each child's pocket money.
- **A calendar** — `calendar.tiedenwerk_family_calendar`, including events that merely
  overlap the window being viewed, so a week's holiday appears on every day of
  it.
- **Two to-do lists** — the shopping list and tasks, both two-way. Tick an item
  in Home Assistant and it ticks here. Adding something to the shopping list
  that is already on it, not ticked off, adds to that item instead of listing
  it twice ([how](AI-Assistants-Capabilities#adding-something-thats-already-on-the-list)).
- **Events** on the Home Assistant bus, so an automation can trigger the moment
  a task is completed or something is added to the shopping list.

Deleting keeps each list's own meaning: a task removed from Home Assistant
lands in the [recycle bin](Recycle-Bin) and can be restored, a shopping item is
gone — the same as deleting either one inside Tiedenwerk.

## Why the events are trustworthy

They are produced by **database triggers**, not by the API layer. Most of
Tiedenwerk's screens write straight to the database, so events raised in the API
would have missed nearly everything a person actually does — ticking a task on
the wall tablet included. A trigger sees every write, whatever made it.

Delivery is resumable: the integration stores the id of the last event it
processed and continues from there, so restarting either system loses nothing.

## If setup fails

The error names which of four things went wrong, because they need different
fixes:

| Message | Means |
|---|---|
| Could not reach Tiedenwerk | wrong address, or Tiedenwerk is down. Use the address **Home Assistant** can reach — not `localhost` |
| Tiedenwerk rejected this token | mistyped, revoked, or expired |
| This Tiedenwerk is older than 1.9.0 | upgrade Tiedenwerk first |
| This token cannot read family data | recreate it with at least `family:read` |

Every API response also carries a short reference that appears on each log line
for that request:

```bash
docker logs tiedenwerk-webapp 2>&1 | grep <reference>
```

## A camera on the wall displays

When the doorbell rings, an automation can put a camera on the wall displays
for a minute — full screen, live and muted — and push it to every phone. The
displays go back to what they were showing on their own; a tap closes it sooner.

The simplest way is to pick the doorbell on the camera itself and let the
integration do the rest — see [Doorbell → camera](#doorbell--camera) below.
Without the integration, or for an automation of your own, `show_camera` can be
called directly.

It needs a token with `announcements:write`, and `family:read` to list the
cameras: `GET /api/integration/v1/cameras` returns each camera's id, name and
doorbell, and `show_camera` takes the id or the name. A `rest_command` calls it.
Every write needs its own `Idempotency-Key`, so the header is a template:

```yaml
rest_command:
  tiedenwerk_show_camera:
    url: "https://tiedenwerk.example/api/integration/v1/services/show_camera"
    method: post
    headers:
      authorization: !secret tiedenwerk_token  # "Bearer <token>"
      idempotency-key: "doorbell-{{ now().timestamp() | int }}"
    content_type: application/json
    payload: '{"camera": "Front door", "duration": 60}'
```

Then add `action: rest_command.tiedenwerk_show_camera` to the doorbell automation.

- `duration` is in seconds, 5 to 300; 60 when left out.
- The wall displays are every device set up as a kiosk. `target_devices` —
  device ids or exact names — picks others instead. Phones get the push either
  way; quiet hours apply to it.
- A second ring while it is up starts the time again.
- Five calls in ten minutes per token, then `429`, so an automation stuck in a
  loop cannot keep taking over the walls. A call answered `400` (a camera name
  with a typo, say) does not count, and neither does a retry with the same
  `Idempotency-Key`.
- If the push is still waiting to go out when the camera goes back, it is
  dropped rather than arriving late.

## Doorbell → camera

Tell Tiedenwerk which doorbell belongs to which camera, and the Tiedenwerk
integration for Home Assistant puts that camera on the wall displays whenever
the bell rings — no automation to write.

### In Tiedenwerk

1. Settings → Cameras, then add a camera or edit one.
2. Under **Show on the screens when this rings**, pick the doorbell. The list
   shows Home Assistant's `binary_sensor`, `event`, `button` and
   `input_button` entities — most doorbells are a `binary_sensor` (a wired or
   Ring/Nest-style bell) or an `event` (Reolink, UniFi Protect and newer
   integrations).
3. Save. A small bell next to the camera in the list shows it has one.

Home Assistant has to be connected (Settings → Home Assistant) for the list to
fill; until it is, the field is there but greyed out. A bell belongs to one
camera: one that another camera already has is greyed out with that camera's
name. Set it to **None** to stop.

Tiedenwerk itself never listens to Home Assistant. It only stores the pair; the
integration reads it.

### What the integration does

The integration reads the pairs from `GET /api/integration/v1/cameras`, watches
those entities, and when one rings calls `show_camera` for its camera: the wall
displays show it full screen for a minute and every phone gets a push, exactly
as described [above](#a-camera-on-the-wall-displays).

It needs:

- **integration version 1.2.0 or newer** — older versions ignore the pairing;
- a token with **`announcements:write`** ("send messages") as well as
  `family:read`. A token made before you wanted this can't be given more
  permissions; create a new one and reconfigure the integration in Home Assistant with it.

What "rings" means depends on the entity: a `binary_sensor` turning on, a new
`event`, a `button` or `input_button` being pressed.

### Without the integration

Use the `rest_command` from [A camera on the wall displays](#a-camera-on-the-wall-displays)
and trigger it from the doorbell yourself:

```yaml
automation:
  - alias: "Doorbell shows the front door camera"
    triggers:
      - trigger: state
        entity_id: binary_sensor.front_door_ding
        to: "on"
    actions:
      - action: rest_command.tiedenwerk_show_camera
```

Leave the doorbell field on **None** in that case, or the integration (if you
add it later) and your automation would both fire.

## For other clients

The integration is one consumer of a documented API, not a special case. The
contract is `webapp/openapi/integration-v1.yaml` in this repository, checked
against the implementation on every CI run — so anything you build against it
is building against the same promises.
