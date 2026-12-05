# RFC-027 — Building on Tiedenwerk: the Integration API and plugins, where they stop and what they could open

| | |
|---|---|
| **Status** | Proposed 2026-12-02. A gap analysis and a set of proposals; nothing here is decided. The owner's open questions are listed at the end |
| **Date** | 2026-12-02 |
| **Read against** | `origin/main` at `e548e390`. Since then #647, #648, #650 and #651 were merged (1.51.0 is out without them; they come in the next release), after a rework that applied this RFC's guards for an outside source of truth: `pocket_money:manage` for hand-made tokens only, syncs that touch only what they own, mass-delete limits with an explicit confirm, `dry_run`, and a log of each push. Where §1–3 describe those areas, read them as the state before that work |
| **Depends on** | RFC-001 (Integration API), RFC-010/011/012 (MCP and assistant scopes), RFC-026 (notification area), `084_change_feed.sql`, the plugin system (`webapp/src/plugins/`, wiki `Plugin-Development.md`) |
| **Prompted by** | External PRs #648, #650, #651 (full-state sync, `pocket_money:read`, pocket-money entries) and #647 (a Games plugin) as evidence of demand |

Tiedenwerk has two ways for someone else to build on it: **out of process**, through the Integration API (and MCP, which sits on it), and **in process**, through build-time plugins. §1–4 cover the API, §5 the plugins and how the two relate. The short version: for most outside use cases the API plus an event stream is the safer surface; plugins are for optional areas that ship in the image.

Marking: **[code]** = verified on `origin/main`, with the path. **[proposal]** = not built, open for decision.

---

## 1. Current state

### 1.1 Shape of the API [code]

| Concern | What exists |
|---|---|
| Surface | 46 route files under `webapp/src/app/api/integration/v1/`, all wrapped by `withIntegrationAuth` (`lib/integration-route.ts`) |
| Auth | Bearer `kbi_…` token, SHA-256 stored, per family (`lib/integration-auth.ts`, `migrations/021_integration_tokens.sql`). Created behind session + settings PIN (`app/api/integration-tokens/route.ts`). OAuth-issued tokens (MCP) are the same table, flagged `assistant` via `oauth_client_id` |
| Scopes | 16, flat, no implication (`INTEGRATION_SCOPES`): `family:read`, `energy:read`, `calendar:write`, `events:read`, `shopping:write`, `tasks:write`, `notes:read`, `notes:write`, `announcements:write`, `meals:write`, `home:read`, `home:control`, `vehicles:read`, `timers:write`, `birthdays:write`, `pocket_money:write`. MCP may grant 15 of them, all except `events:read` (`lib/oauth/config.ts`) |
| Wrong scope | Always 401 `not_authenticated`, never 403 (deliberate, to avoid confirming a token exists) |
| Rate limits | Per token, process-local: 120 reads/min, 30 writes/min (`integration-route.ts`). Assistants only: 30 PATCH/DELETE per 10 min, 2 pending + 5 confirmations per 10 min (`lib/integration-limits.ts`). Messages: 5 per 10 min per token (`messages/route.ts`) |
| Idempotency | `Idempotency-Key` required on 19 create/act routes (`lib/integration-idempotency.ts`); reserve-then-run for money and home actions; keys purged with domain events |
| Conflict detection | **None.** RFC-001 §3 promised `ETag`/`updated_at`; no route reads `If-Match` or returns an `ETag` |
| Pagination | Only `/events` (cursor `after`, `limit` ≤ 200, `has_more`). Everything else is a hard cap with no signal: lists 500, people 500, notes 100, calendar range 500 events / 370 days |
| Error shape | `{error, code, correlationId}` from `lib/api-error.ts`, but only on auth/rate-limit paths. The ~139 handler-level errors are `NextResponse.json({error, code})` without `correlationId` in the body (the `x-correlation-id` header is still set by `proxy.ts`); a few lack `code` too (`family/summary/route.ts:584`, `info/route.ts:44`) |
| Versioning | `/v1` in the path; `GET /info` returns app version and the token's scopes |
| Docs | `webapp/openapi/integration-v1.yaml` (OpenAPI 3.1, 4278 lines), held to the routes, scopes, services and error codes by `e2e/openapi-contract.spec.ts`. It lives in the repo only; it is not served by the app nor attached to releases (RFC-001 §11.1 said it would be) |
| Outbound | Poll only: `GET /events?after=` over `domain_events`, 30-day retention (`api/cron/purge-domain-events`). No webhooks, no SSE for tokens. `/api/realtime` (SSE over the change feed) accepts device sessions only |

### 1.2 Coverage by area [code]

R/C/U/D = read/create/update/delete. "—" = not available. Scope in brackets. MCP column: same routes through `lib/mcp/server.ts` (`TOOL_SCOPES`), unless noted.

| Area | REST (Integration API) | MCP |
|---|---|---|
| Calendar events | R (`family:read`, range + `query`), C U D (`calendar:write`) | R C U D, search |
| Calendars | R | R (writable ones) |
| Countdowns | R, C, D (`calendar:write`); no U | same |
| Tasks | R (`/lists/tasks`, ≤500), C (`/lists/tasks`, `/tasks/batch` ≤15, `services/create_task`), U, D soft (`tasks:write`) | R C U D, complete/reopen, restore |
| Shopping | R, C, U, D **hard** (`shopping:write`); recipe → list | same |
| Notes | R (`notes:read`, ≤100); C **only** via `services/create_note`; U D (`notes:write`) | R C U D, restore |
| Meal plan | R; C, D (`meals:write`); no U by design | same, restore |
| Recipes | R, search, C, U (`meals:write`); no D | same |
| Birthdays | R, C U D (`birthdays:write`) | same, restore |
| People | R only | R |
| School timetable, holidays | R only | R |
| Pocket money | R balances + goals (`family:read`); C booking **request**, PIN-confirmed, ≤500 (`pocket_money:write`); C **immediate** booking via `services/add_pocket_money` (`tasks:write` when this was written, `pocket_money:manage` since 2026-12-05; manual tokens only). No entries list, no U/D, no goals | R, request booking |
| Points, rewards, creatures | R (`/rewards`); C reward request; decision request (PIN) (`pocket_money:write`). No point adjustments, no catalogue write | same |
| Screen messages | R, C (send), acknowledge (`announcements:write`); no D | same |
| Timers | R, start, stop (`timers:write`); no pause | same |
| Attention | R; dismiss via `services/dismiss_attention` (`tasks:write`) | same |
| Recycle bin | R; restore for task, note, meal, birthday | same |
| Home devices | R (`home:read`), act within the catalogue (`home:control`), action status | same |
| Energy, vehicles, weather, week summary | R only | R |
| Cameras | R list; show on screens via `services/show_camera` (`announcements:write`) | — |
| Domain events | R cursor feed (`events:read`) | — (not grantable) |
| Layouts / designed Home, screens & devices, media players, photos, notification inbox (RFC-026), settings, news/stonks, CalDAV/Google config | — | — |

Services: 7 implemented, `show_announcement` and `activate_context` answer 501 (`services/[service]/route.ts:330`). The 501 comment says "Announcements do not exist in Tiedenwerk yet", but `POST /messages` is exactly that now.

### 1.3 Who uses it today [code]

- **Home Assistant** (`tiedenwerk-homeassistant`, `custom_components/tiedenwerk/api.py`): `/info`, `/family/summary`, `/calendar/events`, `/events`, `/lists/{list}` CRUD, `/services/*`, `/cameras`, `/rewards`. Polls every 60 s (`const.py:31`), events included; the WebSocket/SSE of RFC-001 §7 was never built.
- **MCP assistants**: 70 tools over 43 of the 46 routes.
- **Outside apps**: #648/#650/#651 come from a household running an allowance-ledger app and a lists app that treat the board as a mirror.

---

## 2. Gaps and inconsistencies

### 2.1 Scope mismatches [code]

1. **`tasks:write` books money immediately.** `services/add_pocket_money` requires `tasks:write` (`services/[service]/route.ts:154`) and, for a manual token, books at once with no amount cap and negative amounts allowed as withdrawals (`lib/pocket-money/service.ts`). The PIN-gated path for the same act needs `pocket_money:write` and caps at 500. A household giving Home Assistant "tasks" to sync a to-do list also gives it the children's money. This is the one finding I would fix regardless of the rest of this RFC. **Done 2026-12-05** (owner's decision on Q1): `add_pocket_money` needs `pocket_money:manage`, the hand-made-token-only scope the other direct-booking routes use; a `tasks:write` token is refused with the usual 401. No transition period accepting both, and no amount cap added; the service still refuses an assistant's token itself as a second fence.
2. `dismiss_attention` also rides on `tasks:write`; `refresh_integration` (a POST that runs the attention evaluator) on `family:read`.
3. `family:read` is the catch-all read: people, calendar, tasks, shopping, meals, recipes, timetable, birthdays, pocket-money balances, rewards, messages, attention, weather, recycle bin. There is no narrower read, which is what #650 runs into. `notes:read` is the one split-out read.
4. `pocket_money:write` today means "*ask* for a booking, a parent confirms with the PIN" (RFC-012 §3), and reward requests ride on it for that reason. Any route that books directly under the same name changes what every already-granted token can do. Direct booking is a different risk and would need its own name.
5. Scopes on a token cannot be changed after creation (wiki `Home-Assistant.md`: "A token made before you wanted this can't be given more"). `expires_at` exists but the create route never sets it.

### 2.2 Contract gaps [code]

| Gap | Effect |
|---|---|
| No `updated_at`/`ETag` on items, no `If-Match` | Two writers (HA and a phone) overwrite each other silently; a sync client cannot tell what changed |
| No `updated_since` / no delta reads | A mirror must fetch everything every time |
| Silent caps (500, 100, 500 per range) | A list over the cap looks complete; a sync client built on it would delete what it can't see |
| No pagination except `/events` | Same as above; no `has_more` |
| `domain_events` has 5 types (`task_completed`, `shopping_item_added`, `family_event_created`, `device_joined`, `saving_goal_reached`; `053_domain_events.sql`, `082_event_series.sql`) | RFC-001 §5.3 promised `announcement_acknowledged` and `context_changed`; there are no update/delete events at all, so the event feed cannot drive a sync |
| `source`/`actor_id` on events are never set (no code sets `kinboard.event_source` or `kinboard.actor_id`) | Every event says `source = 'app'`. A client cannot ignore its own writes (echo loops), and nobody can tell which token did what |
| No write audit | `last_used_at` (hourly heartbeat) is the only trace a token leaves |
| Shopping delete is hard; task delete is soft | A sync client's mistake on shopping is unrecoverable |
| Max-delete guard only for assistant tokens | A manual token can delete ~300 rows per 10 min under the generic write limit |
| Notes have no `POST /notes` | Create is only in `/services/create_note`, unlike every other area |
| Error bodies missing `correlationId` on handler errors | Minor; header carries it |
| OpenAPI not published | Third parties must read the repo; no versioned spec per release |

### 2.3 Building blocks that exist but aren't exposed [code]

- **Change feed** (`084_change_feed.sql`, `lib/realtime/hub.ts`): every row change on ~35 tables, with `table`, `op`, `family_id` and a trimmed row, over one `LISTEN` connection. It is already the real-time source for screens. It carries no actor or source either.
- **Notification pipeline** (`lib/notifications/*`, RFC-026): per-device delivery rules, quiet hours, an inbox. It is outbound to people (push, desktop), not to machines.
- **Recycle bin** (`056_soft_delete.sql`): soft delete with restore, for todos, notes, meals, birthdays and more.
- **Action requests** (`058_assistant_actions.sql`, `GET /actions/{id}`): a PIN-confirmation flow any write can reuse.

---

## 3. Use cases

| # | Use case | Who wants it | What's missing | Risk |
|---|---|---|---|---|
| U1 | **Outside app as source of truth** (allowance ledger, shopping-list app, task app mirroring into the board) | The #648 household; anyone already using Bring!-style apps | Delta reads, `updated_at`, full-state endpoints or per-item external ids, pagination, guards against mass deletion, a read of pocket-money entries | **High** — one bad push can empty a list or rewrite a child's balance |
| U2 | **Outbound webhooks / event stream** | HA users who want instant triggers, n8n/Node-RED users, the Bridge | Push delivery (SSE for tokens, or webhooks), more event types, `source`/`actor` | Medium — SSRF and data egress for webhooks; SSE is lower risk |
| U3 | **Home-automation triggers** ("task done → light", "shopping list grew → notify on leaving work") | HA, Node-RED | Mostly U2 plus `task_updated`, `timer_rang`, `message_acknowledged`, `reward_requested` events | Low–medium |
| U4 | **Calendar and task tools** (Todoist, Apple Reminders bridges, CalDAV export) | Families with a primary task app | Delta reads, `updated_at`, ETag; tasks as VTODO is a separate feature | Medium |
| U5 | **School/club apps** pushing timetable changes, holidays, club events | Parents with Untis/Sdui-style apps (DE market) | Write for `/schedule` (none today), a source tag so imported events can be told apart and cleaned up | Medium — bulk writes into the calendar |
| U6 | **Budgeting apps** reading allowance entries | Parents doing allowance in YNAB/spreadsheets | `GET` pocket-money entries, a narrow read scope | Low for read; high if write |
| U7 | **Read-only display client** (e-ink frame, second screen, smartwatch, Pi Zero) | Tinkerers, the desktop app's light sibling | Narrow read scopes, a "today" endpoint already close (`/family/summary`), SSE for tokens | Low |
| U8 | **Third-party builders** | Anyone not reading TypeScript | Published OpenAPI, examples, stable error shape | Low |
| U9 | **Screens as an output** (show a message, a camera, a layout for N minutes) | HA ("doorbell → camera" exists), alarm/door sensors | `activate_context` / switch layout per screen; layouts and devices are not in the API at all | Medium — screens are a shared space |

---

## 4. Proposals, in phases

Each phase stands on its own. Scope impact uses the project's rule: a new assistant capability reuses an existing scope of the same risk; a new MCP scope means every assistant must reconnect to get it (consent offers it unticked, `lib/oauth/scopes.ts` `unrequestedScopes`), so it needs a strong reason. Scopes that are **not** offered to MCP (like `events:read`) carry no reconnect cost.

### Phase 0 — fix what's inconsistent (small, no new features)

| Change | Scope impact | Notes |
|---|---|---|
| ~~`add_pocket_money` requires `pocket_money:write` (or a new non-MCP `pocket_money:book`, see Q1), plus the same ≤500 cap~~ **Done 2026-12-05:** it requires `pocket_money:manage` (manual tokens only); no cap added | Breaking for HA tokens that only have `tasks:write`: they need a new token with `pocket_money:manage`. The component's `const.py` (`SERVICE_REQUIRED_SCOPES`) still names `tasks:write` and needs updating so its error names the right scope | Decided without a transition: no release accepts both |
| `has_more` / `truncated: true` on every capped list | None | Additive |
| `updated_at` on every returned item | None | Additive; prerequisite for everything in Phase 2 |
| `POST /notes` alongside the service | `notes:write` | Consistency |
| Handler errors through `apiError` | None | Body gains `correlationId` |
| Drop the stale 501 comment; implement `show_announcement` as an alias of `POST /messages` | `announcements:write` | Closes an RFC-001 promise |
| Set `kinboard.event_source = 'integration'` and the token id (new GUC, e.g. `kinboard.token_id`) in integration writes | None | Lets clients ignore their own echoes; enables audit |
| Serve the spec at `GET /api/integration/v1/openapi.yaml` (unauthenticated, it is already public in the repo) and attach it to releases | None | RFC-001 §11.1 |

### Phase 1 — narrow reads and token hygiene

- **Read scopes per area**, offered to manual tokens and optionally to MCP: `pocket_money:read` first (demand exists), then `calendar:read`, `lists:read`. Routes accept `family:read` **or** the narrow one (the any-of form `withIntegrationAuth` already supports), so no existing token loses anything and no assistant has to reconnect. Whether MCP offers them is Q2.
- **Pocket-money entries, read**: `GET /pocket-money/transactions` with `person_id`, date range, cursor. Read-only. Unlocks U6.
- **Token expiry and scope editing** in Settings (PIN-gated), so a household can narrow a token without reissuing it into every client.
- **Write audit**: a small `integration_writes` table (token, route, op, entity id, at) with the same 30-day retention as `domain_events`, shown per token in Settings. This is the prerequisite for trusting any sync client.

### Phase 2 — sync that is safe to run unattended (U1, U4)

Prefer **per-item external ids plus deltas** over full-state replacement as the default primitive, and offer full-state only with guards:

- `external_source` + `external_id` columns on the synced tables (shopping, tasks, pocket-money entries, calendar events), unique per family. `PUT /lists/{list}/items/by-external/{source}/{id}` upserts one item. Re-running is idempotent without an `Idempotency-Key`.
- `GET …?updated_since=<ts>&include_deleted=true` returns tombstones (soft-deleted rows) so a client can mirror deletes in the other direction.
- `If-Match: <updated_at>` on PATCH/DELETE; 409 `conflict` on mismatch.
- **If full-state endpoints are accepted**, the guards I would require:
  - **Owned rows only**: a full-state push may delete only rows carrying the caller's `external_source`; rows a person added on the board are never touched.
  - **`dry_run=true`** returns the counts and ids it would adopt/insert/update/delete, without writing.
  - **Max-delete**: refuse (409) a push that would delete more than N rows or more than X % of the owned rows, unless `allow_mass_delete=true` is sent; default N = 20.
  - **Soft delete** for shopping items removed by sync (a recycle-bin type `shopping_item`), even though the board itself hard-deletes with Undo.
  - **Audit** row per push with the counts (Phase 1).
  - Money: a ledger sync that rewrites balances is a different risk from a PIN-confirmed booking. It should need its own non-MCP scope (`pocket_money:sync` or similar), never be offered to assistants, and keep `lifetime_saved_cents` semantics (it drives the avatar tier).

Scope impact: shopping/tasks sync stays on `shopping:write` / `tasks:write` (same risk as many DELETEs, which those scopes already allow). Money sync gets a new scope that MCP doesn't offer, so no reconnect.

### Phase 3 — push instead of poll (U2, U3, U7)

Two steps, the cheap one first:

1. **SSE for tokens**: `GET /api/integration/v1/stream` (`events:read`), backed by the existing hub (`lib/realtime/hub.ts`) for wake-ups and by `domain_events` for content, with `Last-Event-ID` = the event cursor so a reconnect resumes losslessly. HA's coordinator could then react within a second instead of 60 s. No new outbound network path, no SSRF surface.
2. **More event types** emitted by triggers: `task_updated`, `task_deleted`, `shopping_item_checked/removed`, `calendar_event_updated/deleted`, `message_acknowledged`, `timer_finished`, `reward_requested/decided`, `pocket_money_booked`. Payloads stay small (ids + changed fields), versioned (`payload_version` exists). Respect RFC-001 Q2: suppress or mark `source = 'sync'` for CalDAV/Google imports.
3. **Webhooks** (later, only if SSE isn't enough — n8n and cloud tools can't hold a stream): per-family subscriptions created behind the PIN, HMAC-signed bodies, retries with backoff from the `domain_events` cursor, and a delivery log. Security: deny private/link-local targets by default with an explicit "allow LAN" switch (most targets on a self-hosted box *are* LAN — Node-RED, HA — so the default needs thought, Q5), no redirects, short timeouts, payload limited to the event (no family data beyond it).

Scope impact: `events:read` covers both; not an MCP scope, so no reconnect. Whether payloads need per-area read scopes (an `events:read` token currently learns task titles without `family:read`) is Q4.

### Phase 4 — screens and new write areas (U5, U9)

- `POST /screens/{id}/show` (message, camera, layout for N minutes) and `activate_context`, under `announcements:write` (same risk as sending a message). Needs a read of screens (`GET /screens`, `family:read`).
- `/schedule` write for school apps, `calendar:write` (same risk as editing events), with `external_source` from Phase 2.
- Layout/designed-Home editing: not proposed; it's configuration, behind the settings PIN in the app, and nobody has asked.

---

## 5. Building on Tiedenwerk: the plugin system

### 5.1 What exists [code]

- **One plugin type, compiled in.** `SurfacePlugin` (`webapp/src/plugins/types.ts`, "v0.1 contract") declares `id`, `navItem`, `settingsItem`, an optional `dashboardWidget`, `isNavVisible`, `useOwnDataCount` and `i18nNamespace`. Plugins are listed in `webapp/src/plugins/registry.ts`: vehicles, energy, cameras, stonks, pocket-money, photos, media. There is no install path for third-party code; the wiki says so (`Plugin-Development.md`: "Build-time, in-repo, not sandboxed").
- **The registry's promise is not true.** `registry.ts` says "build it under `webapp/src/plugins/<id>/`, import its manifest here. No other file touches required." The wiki's own table ("the manifest is not the registration") lists the hand-kept lists a plugin must also be added to: `NAV_ITEMS` in `lib/constants.ts` (`use-visible-nav-items.ts` filters `NAV_ITEMS`, it never appends), the plugins-page copy in `messages/*.json`, the settings landing list in `app/settings/page.tsx`, and three places for a dashboard widget (`types/widgets.ts`, `WIDGET_CONFIGS`, `app/page.tsx`). `dashboardWidget` in the manifest is not read at render time (its own doc comment says so).
- **Pages live outside the plugin folder.** Every plugin's page is in `webapp/src/app/<id>/` and its settings in `app/settings/<id>/` (media: `app/media`, `app/settings/media-players`). The plugin folder holds components and the manifest.
- **On/off per family, client-side only.** `hooks/use-enabled-plugins.ts`: a missing key means enabled, so every plugin is on by default; while the setting loads, `useIsPluginEnabled` returns true. The switch hides the nav entry and the widgets (the hook is used by nav, settings, the dashboard and the widget components). No plugin page checks it, and no API route does, so a switched-off plugin's pages stay reachable by URL and its data stays readable through its routes and the Integration API.

### 5.2 What it is good for today

Splitting optional areas of our own code (cars, stocks, cameras) from the core, with one manifest each, and letting a household hide areas it doesn't use. That is what it was built for, and it does that.

### 5.3 Where it falls short for outside contributors [code, from PR #647's file list]

#647 adds a Games plugin (six games, trivia on the screensaver). It used the system as documented and still touched about 20 source files outside `plugins/games/`:

| Had to touch | Why | Missing extension point |
|---|---|---|
| `app/games/*` (7 pages), `app/settings/games/page.tsx` | Pages can't live in the plugin folder | Plugin-owned routes |
| `app/settings/page.tsx`, `app/settings/plugins/page.tsx` | Settings landing and plugin switch are hand-kept | Read from the manifest |
| `lib/settings-search/registry.ts` | Settings search is a separate list | `settingsSearch` in the manifest |
| `components/screensaver.tsx`, `components/screensaver-trivia.tsx`, `types/screensaver.ts`, `app/settings/screensaver/page.tsx` | No way to add a screensaver card | Screensaver-card hook |
| `lib/constants.ts` (`SCREENSAVER_SKIP_PATHS`, nav) | Interactive pages must not be interrupted; nav is hand-kept | `screensaverSkip` / nav from the manifest |
| `app/api/trivia/route.ts` | Server routes can't live in the plugin folder | Plugin-owned API routes |
| `plugins/types.ts`, `hooks/use-enabled-plugins.ts`, `hooks/use-visible-nav-items.ts` | Needed "off until switched on", which the default-on rule can't express | `defaultEnabled` |

Each of those is a place where a core change can break a plugin, or a plugin change can break core, without a test noticing. It also makes every outside plugin PR a core review.

### 5.4 Proposals, in phases

**Phase P1 — extension points [proposal].** Add to `SurfacePlugin`, and make the core read them:

- `defaultEnabled?: boolean`, with correct loading behaviour: while the setting loads, a default-off plugin reports **off** (hide, don't flash). Today's "true while pending" is only right for default-on plugins.
- **A route guard for disabled plugins**: a shared layout/server check that answers 404 for a switched-off plugin's pages, and the same check in its API routes. Whether the Integration API should also refuse a disabled plugin's data is Q8.
- `screensaverCards`, `screensaverSkipPaths`, `settingsSearch` entries, nav and settings-landing entries, and `dashboardWidget` actually rendered from the manifest instead of hand-kept lists.
- **Plugin-owned API routes**: a manifest map of handlers mounted under `/api/plugins/<id>/…` by one catch-all route, wrapped in `requireSession` and the enabled check, so a plugin can't forget either.
- A test that a plugin which only touches `plugins/<id>/`, `registry.ts` and `messages/*.json` appears everywhere it should (extending `e2e/plugin-registry-i18n.spec.ts`).

**Phase P2 — one folder per plugin [proposal].** Plugin pages under one catch-all route, `app/(plugins)/[plugin]/[[...path]]/page.tsx` plus the settings equivalent, dispatching to page components the manifest exports. Then a plugin is its folder plus one registry line. Existing plugins keep their URLs (the catch-all can serve `/vehicles` as before) and move over one at a time. Cost: Next's per-route code splitting has to be kept by dynamic `import()` in the manifest; the wiki currently forbids dynamic `import()` for plugins, so that rule changes.

**Phase P3 — truly external plugins: an open question, not a proposal.** The security problem, plainly: a plugin today runs with full access, in the family's browser (session cookie, every hook, every screen including the kids' tablets) and on the server (service-role database client and the per-family secrets in `integration_secrets`: Home Assistant token, camera passwords, CalDAV and Google credentials). Installing a third-party plugin would be handing a stranger the household. The options I see:

| Option | What it buys | What it costs |
|---|---|---|
| **External apps use the Integration API instead** | Scoped token, revocable, rate-limited, no code in our process. Combined with SSE/webhooks (§4 Phase 3) and a "show on screen" call (Phase 4), it covers most of what an outside plugin would do | No UI inside Tiedenwerk beyond messages/cameras on the screens |
| **Sandboxed iframe widgets** (`sandbox` without `allow-same-origin`, served from another origin, talking to the host by `postMessage` with a scoped token) | A plugin can draw a tile or a page without touching the session | A real design: a message protocol, CSP, sizing, the kiosk's performance; still client-side only |
| **Signed registry of reviewed plugins** | Third-party code that someone vetted | Someone has to review and sign every version; it's still full access once installed; a supply-chain target |
| **Stay as today** (in-repo PRs only) | No new attack surface | Every outside plugin is a core PR (#647) |

My recommendation: P1 now (it helps our own plugins and in-repo contributors), P2 when a second outside plugin arrives, and answer outside demand with the Integration API, events and a sandboxed-iframe widget at most. No server-side third-party code.

### 5.5 How this ties to the API

The use cases in §3 that look like "plugins" (a budgeting view, a school feed, a trivia source, a display client) mostly need data in and out, not code inside Tiedenwerk. The API already has what a plugin lacks: per-capability scopes, revocation, rate limits, idempotency, a contract test and family isolation in one function. An in-process plugin has none of those boundaries. So the extension order I'd suggest to outside builders is: Integration API first, events for reacting, a screen call for showing something, and an in-repo plugin only for a new area that should ship in the image for everyone.

---

## 6. Security considerations

- Every new write path inherits the family scoping in `withIntegrationAuth`; nothing above needs a second auth mechanism.
- The undifferentiated 401 stays; a 409 from a max-delete guard is fine because it only reaches an authenticated caller with the scope.
- Process-local limits are correct for one container but reset on restart; a sync client's guard must not rely on them. That is why Phase 2 puts the guards in the request (counts, dry run), not in the limiter.
- Manual tokens are exempt from the assistant delete budget by design (HA "Clear completed"). Owned-rows-only plus max-delete covers sync without touching that exemption.
- Webhooks are the only proposal that sends family data off the box on Tiedenwerk's own initiative; keep them last and opt-in per target.
- Anything touching money stays away from MCP unless it is PIN-confirmed.
- Plugins have no boundary at all: in-repo review is the only control. The P1 route guard closes "switched off but reachable by URL", not "trusted". No third-party plugin code should run on the server (§5.4 P3).

## 7. Open questions for the owner

1. ~~**Phase 0 #1**: move `add_pocket_money` to `pocket_money:write` (assistants are refused there anyway), or give manual-token direct booking its own name (`pocket_money:book`), keeping `pocket_money:write` meaning "ask"? I lean to the separate name.~~ **Decided:** the existing direct-booking scope `pocket_money:manage` (a separate name from `pocket_money:write`, never offered to assistants), with no transition period. Done 2026-12-05.
2. Should MCP offer narrow read scopes at all? It costs nothing for existing connections (offered unticked), but adds rows to the consent page.
3. Full-state sync endpoints, or external ids + deltas only? Full-state is what the #648 household already runs; deltas are safer and serve more clients.
4. Should `events:read` payloads be filtered by the token's read scopes?
5. Webhooks: allow LAN targets by default (useful, SSRF-ish) or require a switch?
6. Retention: 30 days for events, audit and idempotency keys — enough for a Bridge offline for a week (RFC-001 Q1), yes; for sync audits?
7. Is the Bridge (RFC-001/002) still the target third consumer? Several Phase 3 choices (SSE vs webhooks) depend on it.

Plugins (§5):

8. Should switching a plugin off also close its data to the Integration API and MCP (e.g. vehicles), or is the switch only about what the screens show?
9. Should new plugins, our own included, default to off (`defaultEnabled: false`), or only outside ones?
10. Is P2 (one catch-all route, dynamic `import()` in manifests) worth the change to the plugin rules, or is P1 enough until a second outside plugin arrives?
11. Do you want any form of third-party plugin at all? If yes, which line: sandboxed iframe widgets only, or a reviewed/signed registry? If no, say so in the wiki and point outside builders to the Integration API.
12. Who reviews an outside plugin's PR, and is a plugin "owned" by its contributor afterwards (maintenance when core changes)?

## 8. Not in this RFC

Reviewing #648/#650/#651; a cloud relay (RFC-019 was withdrawn); provider plugins (alternative backends for an existing surface, deferred in `types.ts`); GraphQL or a v2.
