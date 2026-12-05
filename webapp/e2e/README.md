# Tiedenwerk tests

Every test in the repository is a Playwright spec in this folder, sharing
`../playwright.config.ts`. Playwright is used as the test runner even for the
specs that never open a browser.

## The four projects

| Project | Runs | Needs |
|---|---|---|
| `unit` | the specs that never open a page: source checks, pure functions, and specs that talk to the database or PostgREST from Node | nothing for most; the database specs skip when there is no database |
| `desktop` | the specs that drive a browser, at 1280×900 | a running app, mostly a family |
| `mobile` | the same, at 390×844 | the same |
| `webkit` | the same in WebKit (Safari's engine), at 1440×810 | the same |

Which project a file belongs to is worked out from its source when the config
loads (`spec-projects.ts`): a file that takes one of Playwright's fixtures
(`page`, `request`, `browserName`, `baseURL`, …), launches a browser itself, uses
a browser type, or imports a helper that does, is a browser spec; everything
else is `unit`. You don't register a new spec anywhere. When in doubt a file
counts as a browser spec, the `unit` project has no browser at all (a spec put
there by mistake fails on its first `page`), and `spec-projects.spec.ts` checks
the split from the other side.

WebKit is the one that matters for layout: `desktop` and `mobile` are both
Chromium, and a CSS rule Chromium honours and WebKit ignores passes both. Run
anything layout-shaped with `--project=webkit` too.

## Running

From `webapp/`. Browser specs need the browsers once:
`npx playwright install chromium webkit`.

```bash
# The fast suite: every spec in the unit project, no stack needed. The same
# set the "Specs" check runs there on every pull request.
npm test

# Against a running stack (see below): the unit specs plus every browser
# spec, in Chromium at desktop size.
FAMILY_CODE=DEMO01 npm run test:stack

# One file, in whichever projects it belongs to
npx playwright test e2e/festivals.spec.ts

# One test in it, by name
npx playwright test e2e/festivals.spec.ts -g "Holi"

# A browser spec in one engine
npx playwright test e2e/home-hero-layout.spec.ts --project=webkit
```

A spec file must never throw while it is loaded: one that does stops
Playwright collecting every other file too, and the run finds 0 tests. A spec
that needs something it doesn't have skips (`test.skip(!FAMILY_CODE, …)`).

### Against a running stack

Browser specs, and the `unit` specs that read or write the database, run
against an app you started yourself: `npm run dev` on port 3000, set up as in
[CONTRIBUTING → Running the app from source](../../CONTRIBUTING.md#running-the-app-from-source),
or any other Tiedenwerk you can reach. `./start.sh seed-demo` in
`webapp/docker` adds a demo family with the join code `DEMO01`.

| Variable | What |
|---|---|
| `PLAYWRIGHT_BASE_URL` | The app's address. Default `http://localhost:3000`. |
| `FAMILY_CODE` | A family's join code on that server. Most stack specs skip without it; with it set, a spec that finds no database fails instead of skipping, because the run promised a stack. |
| `POSTGREST_URL` | PostgREST on loopback (`http://localhost:3010` with the dev overlay), for specs that use the service-role key: the app's own `/rest/v1` refuses that key from outside. |
| `JWT_SECRET` | The stack's secret (`webapp/docker/.env`). The service-role key and family tokens are derived from it. |
| `TIEDENWERK_SERVICE_ROLE_KEY` | The service-role key itself, instead of deriving it. |
| `SUPABASE_URL` | The app's address, for specs that act as a family's browser from Node. The name is historical. |
| `TIEDENWERK_DB_CONTAINER` | The database container the SQL specs `docker exec` into. Unset, the first of `tiedenwerk-db` and `kinboard-db` that answers `SELECT 1` is used. |
| `PLAYWRIGHT_DEVICE_NAME` | The device name the smoke suite joins as. |
| `PLAYWRIGHT_AUTOSTART_DEV` | `1` makes Playwright start `npm run dev` itself and wait for it. Off by default, so it never fights a dev server that is already running. |

On the server side, specs that create families of their own need it started
with `TIEDENWERK_ALLOW_NEW_FAMILIES=true` (a server with a family refuses new
ones otherwise), and a long run may need `SESSION_RATE_LIMIT_PER_MINUTE`
raised, or joins start answering 429. For `next dev` both go in
`webapp/.env.local`.

`.github/workflows/e2e.yml` boots a stack from source, seeds `DEMO01` and runs
the stack specs, in the order and with the settings they need. It is the
reference when a stack spec behaves differently on your machine.

Which specs it runs is worked out, not listed (`e2e/ci-stack.ts`,
`scripts/ci-stack-specs.mjs`), in two tiers. **Blocking** ("Boot stack +
smoke", "Boot stack + WebKit layout"): the specs these jobs ran by hand
before December 2026, proven on CI's production-build stack; first, one at
a time, its `*-migration` specs. **Extended** ("Stack specs, extended",
two halves, reports only): every other spec that needs a stack, phone-only
specs in `mobile` among them. It never fails the run; its failed and flaky
tests are listed in the job summary and the Playwright report is uploaded.
A new spec lands in the extended tier without being registered, and moves
to blocking after 10 consecutive green extended runs on main, by adding its
name to `BLOCKING_CHROMIUM`.

One that needs something the CI stack doesn't have (a real Home Assistant,
a dev server, a database it may empty) goes into `NOT_ON_THE_CI_STACK` with
the reason; `ci-stack.spec.ts` fails on a stack spec that is in no tier or
in two, and on a spec named in the workflow by hand. A single test that is
known broken on the CI stack (a product problem, or one not understood yet)
goes into `QUARANTINE` there, with what it showed and "tracked in #711";
both tiers set `E2E_QUARANTINE=1` and leave it out, a local run keeps it.
It comes off the list with the fix.

## Writing a spec

- **Prefer calling a function over reading source text.** A spec that imports
  the function and checks what it returns keeps working when the code is
  reformatted; one that matches the source with a regular expression does not.
- **Getting a session.** `session.ts` (`establishSession`) gives a page a
  family session without the join screen, joining once per worker;
  `throwaway-family.ts` makes a family of its own for a test that needs known
  settings, and deletes it afterwards. Don't change the shared demo family's
  settings: every other spec on that database reads them.
- **Changing something family-wide** ("Allow AI assistants", the settings
  PIN, the Home Assistant connection): do it in a family of the spec's own.
  `helpers/own-family.ts` inserts one straight into the database (no
  browser, no `TIEDENWERK_ALLOW_NEW_FAMILIES`) and returns its join code
  for `postJoin`; `deleteOwnFamilies(prefix)` removes it with everything in
  it. `mcp-oauth-flow.spec.ts` is an example. Putting the setting back in
  `afterAll` is not enough: the specs running beside it see it changed.
- **Name what you create, and remove exactly that.** Devices, families and
  rows a spec creates carry a prefix of its own, `e2e-<spec name>-` (for
  example a device with `hardware_id` `e2e-holiday-widget-1`), and its
  `afterAll` deletes by that prefix and nothing broader. Specs run in
  parallel against one database: a cleanup that matches another spec's rows
  signs its devices out mid-test. Older specs use `claude-<spec>-`; the
  rule is the same.
- **Specs that call route handlers in-process** use `helpers/test-peer.ts`:
  `lanPeer()` for a client address (a bare `X-Forwarded-For` is not believed
  without a trusted proxy) and `allowNewFamilies()` where the test creates
  families.
- **Migrations against the shared database** take the lock in
  `whole-database.ts` (`acquireWholeDatabase`, `releaseWholeDatabase`), so two
  specs never rebuild the same tables at once.
- **A spec that stubs an API call with `page.route`** sets
  `serviceWorkers: "block"`: the app's service worker answers `fetch` before
  Playwright's routing sees it. Count the interceptions, so a route that
  never fires can't be the reason the test is green.
- **Waiting for a page:** use `waitUntil: "domcontentloaded"`. `networkidle`
  never comes while the live-update connection is open.

### Leftovers

A run that was interrupted, or a spec that never cleans up, leaves its test
devices and families behind. They are harmless, but a long-lived dev
database collects them. Every one carries an `e2e-` or `claude-` prefix, so
they can be found, looked at, and then removed. Only between runs: a spec
that is running needs its rows.

```bash
docker exec -i <db container> psql -U postgres -d postgres <<'SQL'
SELECT hardware_id, name, created_at FROM devices
 WHERE hardware_id LIKE 'e2e-%' OR hardware_id LIKE 'claude-%' ORDER BY created_at;
SELECT id, name, created_at FROM families
 WHERE name LIKE 'e2e-%' OR name LIKE 'claude-%' ORDER BY created_at;
SQL
# then, if that list is what you expect:
docker exec -i <db container> psql -U postgres -d postgres <<'SQL'
DELETE FROM devices WHERE hardware_id LIKE 'e2e-%' OR hardware_id LIKE 'claude-%';
SQL
```

A test family with rows in the recycle bin needs those deleted twice (the
first delete only bins them) before the family itself goes;
`deleteOwnFamilies` in `helpers/own-family.ts` does that for a prefix.

## Smoke

`smoke.spec.ts` is the behaviour net for a whole install: `/join` renders, and
with `FAMILY_CODE` every main route loads without a console error. It fails a
route on any `console.error` or `pageerror`; known-noisy messages (HMR chatter,
the React DevTools hint) are filtered in `IGNORED_CONSOLE_PATTERNS` at the top
of the file. Keep that list short — every entry is a thing we've explicitly
chosen to tolerate, with a comment saying why.

```bash
FAMILY_CODE=DEMO01 npx playwright test e2e/smoke.spec.ts
```

## Screen matrix

Home and the screensaver on every screen Tiedenwerk is hung on (portrait and landscape wall panels at 100% and 150%, tablets, phone, 2560x1440), in de/en/fr, screenshotted and measured for edge distance, overlap, overflow, clipped text and the portrait clock width. Not a Playwright spec: it needs a running stack, a dev server and a family join code, and it temporarily seeds `matrix-` events and birthdays and dismisses the family's run-out timers (all put back afterwards, also on Ctrl-C). Point it only at a demo or test family: that family's real screens see the changes while it runs.

```bash
npm run screens -- --base http://localhost:3157 --code DEMO01
npm run screens -- --code DEMO01 --only portrait-1080 --locales de --views saver-large
```

Output goes to `e2e/screen-matrix/` (PNGs, `report.json`, `index.html` contact sheet). A full run is 72 shots and takes about 25 minutes. See the header of `scripts/screen-matrix.mjs` for all options, including `--strict`.

## Wiki screenshots

`visual-audit.spec.ts` is not a test: it screenshots every route into
`e2e/screenshots/` for the wiki, and needs `FAMILY_CODE`.

```bash
FAMILY_CODE=DEMO01 npm run visual-audit
```

See `docs/wiki/screenshots/` for the capture toolchain that wraps it (theme and
viewport matrix).
