# Screenshot toolchain

Automated capture of the wiki's `> TODO: screenshot` markers using a local
Tiedenwerk demo stack seeded with anonymized prod data, with mock external
services for HA, Tesla, and cameras.

## TL;DR

```bash
npm ci                                  # toolchain deps (faker, pg, sharp, playwright)

# 1. start the demo database stack: db + db-init + rest (PostgREST), own
#    compose project (kinboard-demo), own ports (5472, 127.0.0.1:3211) and
#    subnet; writes demo.env with demo-only secrets on first run
./scripts/2-bringup.sh

# 2. pull a data-only dump of prod (read-only pg_dump as supabase_admin over
#    `ssh unraid`) into DUMP_DIR — outside the checkout, REAL data
./scripts/1-clone-prod-db.sh

# 3. schema from the migrations (migrate.sh), then the dump
./scripts/3-restore.sh

# 4. scrub PII and verify (REQUIRED; exits 1 if anything real is left)
node scripts/4-anonymize.mjs
node scripts/4b-seed-extras.mjs        # notes, todos, shopping list, rewards (in
                                       # CAPTURE_LANG, default de); festivals,
                                       # weather effects and the screensaver off
                                       # (the English wiki's shopping shots want
                                       # CAPTURE_LANG=en: the list is named in it)

# 5. mocks + webapp/.env.development.local, then the checkout's webapp as
#    `next dev --webpack` on :3201 (foreground; STOP_FILE ends it)
./scripts/5-bringup-app.sh
./scripts/5b-webapp.sh                  # runs the webapp in the foreground

# 6. capture — bootstrap first, then each project (themes are per run)
npx playwright test --config=playwright/playwright.config.ts --project=bootstrap
npm run capture -- --project=kiosk-portrait 11-routes
SCREENSHOT_THEME=light npm run capture -- --project=kiosk-portrait-light 11-routes
npm run capture -- --project=mobile-iphone-17-pro 11-routes
SCREENSHOT_THEME=light npm run capture -- --project=mobile-iphone-17-pro-light 11-routes
npm run capture -- --project=extras    # phone PNGs + out/landing/ (LANDING_DIR; the landing repo keeps that set)
npm run capture -- --project=kiosk-portrait 12-layouts
# the landing page's moments: festivals, weather, creatures, a message, the
# assistants, the rewards page, French/Chinese, the barcode sheet
# (MOMENTS=walk,loop,... limits it; REWARDS_LANGS=de one rewards language);
# then the creature loop's frames into WebM + MP4
LOOP_FRAMES_DIR=/tmp/creature-loop npm run capture -- --project=moments
./scripts/encode-loop.sh /tmp/creature-loop
SCREENSHOT_THEME=light npm run capture -- --project=kiosk-portrait-light 12-layouts

# 7. optional: frame the mobile shots (needs frames/iphone-17-pro.png)
node scripts/6-frame-mobile.mjs

# 8. stop everything; --purge also deletes the database volume and the dump
./scripts/9-teardown.sh --purge
```

Every capture is taken on one neutral day, `scripts/capture-date.mjs`: the
second Monday of September at 10:30 (`CAPTURE_DATE=YYYY-MM-DD` overrides).
The seed dates todos and meal plans from the same day. Nothing seasonal shows:
festivals and weather effects are switched off in the family's settings, and
no month theme is forced. (12-layouts keeps the real clock: it creates its own
events relative to now.)

Since 1.15 there is no Kong, gotrue, realtime, storage or imgproxy: the
demo runs the slim stack's database services in docker and the webapp from
this checkout, so the captures show the branch's own UI. `ROUTES=name,name`
limits 11-routes to some images.

## What it does

Real prod data has the right shape (event density, recipe count, message
length) that hand-seeded fixtures never quite get right. So we clone the
prod DB, anonymize it locally, and screenshot against that.

Mock external services fill in the live-data surfaces (`/home-automation`,
`/energy`, `/cameras`, `/tesla`) so all wiki pages render with believable
content even though no real HA/Tesla account is involved.

```
prod NAS                              dev machine
────────                              ───────────
  ┌─────────────────┐                 ┌──────────────────────┐
  │ kinboard-db     │                 │ docker: kinboard-demo│
  │ (your prod      │ ──── pg_dump ──►│  db :5472, rest :3211│
  │  install)       │                 │  ↓ restore + anonymize│
  │                 │                 │                      │
  └─────────────────┘                 │ host: next dev :3201 │
                                      │  mock-ha:8123        │
                                      │  mock-tesla:8124     │
                                      │  mock-go2rtc:1984    │
                                      └──────────────────────┘
                                                ↓
                                      ┌──────────────────────┐
                                      │ Playwright           │
                                      │ ↓                    │
                                      │ docs/wiki/images/    │
                                      └──────────────────────┘
```

## File layout

```
docs/wiki/screenshots/
├── README.md                   # this file
├── docker-compose.override.yml # demo overlay: mocks; webapp/cron/go2rtc disabled
├── demo.env(.example)          # PROJECT_NAME, ports, subnet, DATA_DIR/DUMP_DIR, secrets
├── package.json                # screenshot toolchain deps
├── scripts/
│   ├── lib.sh                  # demo.env loading, `dc` (compose), bounded waits
│   ├── 1-clone-prod-db.sh      # ssh + read-only pg_dump → DUMP_DIR
│   ├── 2-bringup.sh            # db + db-init + rest
│   ├── 3-restore.sh            # migrate.sh, then the data-only dump
│   ├── 4-anonymize.mjs         # scrub PII, verify, mark the DB anonymized
│   ├── ha-generic.mjs          # the generic HA household (ids, names, states)
│   ├── generate-mock-entities.mjs # mocks/ha/entities.json from the demo DB
│   ├── 4b-seed-extras.mjs      # add notes + todos (prod has none)
│   ├── 5-bringup-app.sh        # mocks + webapp/.env.development.local
│   ├── 5b-webapp.sh            # next dev --webpack on WEBAPP_PORT
│   ├── 6-frame-mobile.mjs      # composite mobile shots into iPhone 17 Pro frame
│   ├── encode-loop.sh          # creature loop frames → WebM (VP9) + MP4 (H.264)
│   ├── 9-teardown.sh           # down; --purge deletes volume + dump
│   └── check.sh                # TODO markers vs images/
├── mocks/                      # HA, Tesla, go2rtc, OpenWeatherMap
├── frames/iphone-17-pro.png    # device frame for marketing shots (BYO asset)
└── playwright/
    ├── playwright.config.ts    # kiosk-portrait + mobile (+ -light) + extras + bootstrap
    ├── helpers.ts              # prepare (news stub), waitForReady, snap()
    ├── 00-bootstrap.spec.ts    # joins via the API, writes storageState.json
    ├── 11-routes.*.spec.ts     # every route/settings page the wiki shows
    ├── 12-layouts.kiosk.spec.ts# layout editor, screensaver
    └── 13-extras.spec.ts       # phone PNGs, landing-page hero set
    └── 14-moments.spec.ts      # landing-page moments (settings switched per shot)
```

The database volume and the dump live in `DATA_DIR` / `DUMP_DIR`
(default `~/.cache/kinboard-screenshots/`); the scripts refuse a path inside
the checkout.

## Anonymization

`scripts/4-anonymize.mjs` collects every real name the database holds
(people, birthdays, the family, Google mapping rules), maps each name token to
a stable German fake, and then:

| What | Treatment |
|---|---|
| `families` | "Familie Sommer", new random join code |
| `people`, `birthdays` | Fake names (family members from short German lists); avatars and images cleared; every date drawn fresh at random (children / adults / year-unknown in the real proportions, nothing taken from the real date) |
| `devices`, `layouts` | Neutral names; fingerprints, hardware ids, user agents cleared |
| `events`, `event_series` | Titles from a German template list (public waste titles and the holiday calendar kept); description, location, remote ids cleared; private events moved a few weeks and to a random weekday and start time (07:00–20:00, quarter hours, same duration); a series moves as one (rule's BYDAY, first occurrence, occurrences) |
| `schedules`, `schedule_periods` | Subjects shuffled per child and day; the school's bell times replaced by a generic schedule that shares no start time with the real one |
| `calendars` | Demo Google ids; CalDAV/ICS URLs cleared |
| `messages` | Bodies replaced with demo notes |
| `recipes` | Importer author handle and description dropped |
| `pocket_money_goals` | Every savings goal renamed from a neutral list ("Fahrrad", "Lego-Set", "Inliner", …) and its picture cleared; the old name replaced in booking notes and withdrawal reasons |
| `point_rewards`, `point_redemptions` | Every reward renamed from the demo catalogue in `scripts/rewards-catalogue.mjs` ("Extra Gutenachtgeschichte", "Filmabend aussuchen", …), in `CAPTURE_LANG` (default `de`), with the catalogue's icon; a request takes its reward's new title; an adjustment or booking note that repeats an old title gets the new one |
| `settings` | HA URL → the mock; Immich cleared; weather → Berlin; camera URLs and auth replaced; Google mapping patterns follow the name map; stored palette removed (the default shows) |
| Home Assistant (`settings.home_assistant`: dashboards, `rooms_config`, `energy_config`, `tesla_config`, `dashboard_cards`; `rooms`, `catalogue_items`, `media_players`, `vehicles`; camera names in `settings.cameras`) | Every entity id mapped onto the generic household in `scripts/ha-generic.mjs` (lamps, Saugroboter, Batteriespeicher, Stromzähler, E-Auto, four media players), consistently, so every reference still resolves; rooms become generic rooms that share no name with the real ones; card, catalogue and player names follow the new entity; the car is "E-Auto"; cameras "Eingang", "Hof", … |
| secrets, sessions, tokens, push, notifications, assistant requests, attention items, domain events | DELETED (HA gets a demo token for the mock) |
| everything else | Every real name token replaced in every text/JSON column |

It then dumps the anonymized data and searches it for every real name token,
the family name, the old join code, the home town, the integration hosts,
private IPs, base64 images and e-mail addresses; it regenerates
`mocks/ha/entities.json` and searches every setting, the HA tables and that
file for each real entity id, each real room / device / card / player / car /
camera name and each device model found in the ids; it checks that no savings
goal's old name is left in the dump (nor a word of it in the pocket-money
tables), that every goal has a neutral name and no picture; that no reward's old
title is left in the dump and every reward and request is titled from the
catalogue in `CAPTURE_LANG`; and that no birthday
or birth date, no private event's weekday + start time and no timetable start
time is still the original one; it exits 1 on any hit
(`VERIFY_ONLY=1` runs just that check — on a fresh restore it fails, as it
should). Only a clean run marks the database (`tiedenwerk.screenshot_demo`);
`5-bringup-app.sh` refuses to start without the mark and `3-restore.sh` drops
it. **Still look at every image before committing it.**

## Rewards follow the capture language

A reward's title is text a parent typed, so the database holds it in one
language, and a German capture with "Choose movie night" on it gives the game
away. The demo's rewards come from `scripts/rewards-catalogue.mjs`, which has
each one in German and English. `CAPTURE_LANG=de|en node scripts/4b-seed-extras.mjs`
puts the catalogue in place in that language (re-titling what is there, adding
what is missing, re-titling requests and notes that name a reward) and then
checks that no reward, request or note is in the other language or off the
catalogue; it exits 1 otherwise (`VERIFY_ONLY=1` runs only the check).
14-moments' rewards shot runs it per language and checks the cards on screen
before saving `rewards-{en,de}-{light,dark}.png`; the run ends back on `de`.

## Mocks

### Mock HA (`mocks/ha/server.js`)

Implements just enough of the HA REST + WebSocket API for Tiedenwerk to
render `/home-automation`, `/energy`, and `/cameras`. Its entities come from
`entities.json`, which `4-anonymize.mjs` regenerates (through
`scripts/generate-mock-entities.mjs`) from the entity ids the anonymized
database references; names and states come from `scripts/ha-generic.mjs`.

- `GET /api/states` — full entity list (~30 entities: lights in 4 rooms,
  climate, covers, locks, scenes, the battery storage's energy sensors,
  person trackers, cameras)
- `GET /api/states/:id`
- `POST /api/services/:domain/:service` — accepts toggle/set commands and
  updates the in-memory entity state for visual feedback
- `GET /api/history/period` — generates believable curves: sine for solar
  (peaks at noon, zero at night), ramp for battery SoC, ±10% jitter for
  other sensors
- `GET /api/camera_proxy/<id>` — returns a labeled SVG placeholder so
  `<img>` tags render
- WebSocket `/api/websocket` — minimal `auth` + `subscribe_events` +
  `get_states` support so Tiedenwerk's live-update path works

### Mock Tesla (`mocks/tesla/server.js`)

Returns canned state for one generic electric car, "E-Auto" (parked at
"home", 67% battery, currently charging at 11 kW). Implements:
- `POST /oauth2/v3/token` — returns a permanent demo bearer
- `GET /api/1/vehicles`, `/api/1/products`
- `GET /api/1/vehicles/:id`, `/data_request/:bucket`, `/vehicle_data`
- `POST /api/1/vehicles/:id/wake_up`, `/command/*` — accepts everything

The car render image already lives at `webapp/public/images/tesla-model-y.png`
in the main repo, so the widget renders correctly without any extra setup.

### Mock go2rtc (`mocks/go2rtc/`)

nginx with a static SVG that doubles as a demo MJPEG stream. Implements:
- `GET /api/streams` — returns 3 fake streams
- `GET /api/stream.mjpeg?src=*` — redirects to the SVG
- everything else under `/api/` returns `{}` so probes don't error

### Mock OpenWeatherMap (`mocks/weather/server.js`)

`/weather` and `/forecast` for Berlin: a mild, cloudy day. `POST
/__condition?set=rain|snow|default` (or `WEATHER_CONDITION` at start) makes
the conditions and every forecast slot rain or snow, for the weather-effect
shots; 14-moments also moves the family's weather location a few metres per
condition, since the webapp caches a place's weather for ten minutes.

## Tracking + embedding

After `npm run capture`:

```bash
./scripts/check.sh   # report ✅ DONE / ⏳ PENDING / ⚠ ORPHAN status
./scripts/embed.sh   # replace `> TODO: screenshot of X` with ![X](images/X.png)
```

The wiki's `Screenshots-needed.md` is the source-of-truth checklist.

## Known caveats

- **iPhone 17 Pro frame asset** is BYO. Drop a free-licensed mockup PNG at
  `frames/iphone-17-pro.png` (with transparency on the screen area) before
  running `6-frame-mobile.mjs`. Sources: Mockuphone, Facebook Design
  Resources, Figma Community.
- **iOS Add-to-Home-Screen flow + native install prompt screenshots**
  cannot be captured by Playwright — those are real-device shots only.
- **The dump in `$DUMP_DIR/prod-dump.sql.gz` is real prod data.** Delete it
  (`9-teardown.sh --purge`) when the captures are done.

## Re-running

- UI changed, same data → restart `5b-webapp.sh`, re-run step 6.
- Prod data shape changed → from step 2 (clone), then 3, 4, 4b.
- New wiki page → add it to `11-routes.*.spec.ts` (or a spec of its own).
