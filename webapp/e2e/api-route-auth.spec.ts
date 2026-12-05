import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { handlersCallingUnconditionally, handlersWhere, views, type Region, type Views } from "./helpers/route-source";
import { RouteAuthOrder, type Mechanism } from "./helpers/route-auth-order";

/**
 * Every API route that reaches past Row-Level Security must check the session.
 *
 * `createAdminClient()` returns the service_role client. It is BYPASSRLS: no
 * policy applies to it, so whatever the route filters on is the entire access
 * control. Most of these routes filtered on a `family_id` the caller supplied
 * — an id that lives in localStorage, in request URLs and in server logs, and
 * that the codebase's own comments describe as not secret. So they were, in
 * practice, open: `GET /api/export?family_id=…` returned a family's whole
 * database, and `DELETE /api/family` destroyed one, with no credential at all.
 *
 * That is what this scans for. It is a source scan rather than a live probe
 * because it has to hold for routes nobody thought to test, including ones
 * added next year — the failure mode being guarded against is *forgetting*,
 * and a test suite listing endpoints by hand forgets the same way a developer
 * does.
 *
 * Its sibling e2e/family-scope.spec.ts checks the next question down — that a
 * route filters rows by family — but only over dynamic routes (its walk keeps
 * `full.includes("[")`), which is why none of /api/export, /api/family,
 * /api/settings or /api/pin were ever in its scope.
 *
 * Two signals, because "uses the admin client" is necessary but not
 * sufficient: several routes never touch Postgres directly and instead read a
 * family's stored integration credentials through lib/integration-secrets,
 * which uses the service-role client on their behalf. /api/homeassistant is
 * the sharp example — it proxies calls to a household's Home Assistant with
 * that household's access token, so an unauthenticated one is a door opener.
 */
const PRIVILEGED = [
  "createAdminClient",
  // These reach the service-role client indirectly, to read or write the
  // secrets a family has stored (API keys, CalDAV passwords, access tokens).
  "getMergedSetting",
  "getStoredSecrets",
  "upsertSecrets",
  "deleteSecrets",
  "getCaldavCredentials",
  // OAuth storage for assistants (RFC-010) reaches the service-role client on
  // the route's behalf, like the secrets helpers above.
  "createOAuthStore",
  "registerDcrClient",
  // A family's own install keys (RFC-023 §4.4, lib/api-keys.ts): these take a
  // family id and read its stored key with the service-role client.
  "resolveOpenWeatherKey",
  "resolveGoogleClient",
];

/**
 * How a route (or one handler) that is not behind a boundary is protected:
 * `by` says it in words; `checks` names the calls that are its own check, so
 * the order scan below holds them to the same rule as requireSession (before
 * anything is read, fetched or answered); `before` the calls allowed ahead of
 * that check (reading the credential it compares against, a gate that only
 * refuses); `publicAnswer` that answering is public, and only reading or
 * fetching must wait. No `checks` and no `publicAnswer`: public, and the
 * reason is the whole argument.
 */
type Protection = Mechanism & { by: string; reason: string };

/**
 * Routes that are privileged AND deliberately reachable without a session.
 *
 * Each entry is a decision, not an exemption to be granted for convenience —
 * adding one means arguing that an anonymous caller from the internet may do
 * this. The reason is written next to it so the next person can disagree with
 * the argument rather than guess at it.
 */
const PUBLIC_BY_DESIGN: Record<string, Protection> = {
  // Docker's healthcheck, which has no cookie jar. Returns {status, version,
  // db} and nothing family-shaped; the DB touch is a bounded count(*).
  "health/route.ts": { by: "nothing for the plain check; ?deep=1 compares CRON_SECRET in the handler", reason: "container healthcheck, no family data in the response" },

  // The two routes that mint sessions. Requiring one would be circular.
  // Both are rate-limited (lib/rate-limit) because they write rows.
  "session/join/route.ts": { by: "the join code, looked up in the handler: the lookup is the check", reason: "issues the session; validates the join code itself" },
  "session/create/route.ts": { by: "nothing: a new family only where new families are allowed, rate-limited", reason: "issues the first session for a new family" },

  // The quick-rejoin pair, for the same circular reason as the two above: they
  // run on /join, before a session can exist.
  //
  // `recognize` only looks up the device's saved random hardware ID; a
  // guessable browser fingerprint cannot enumerate households or mint a
  // session through `resume`. Both are rate limited.
  "session/recognize/route.ts": { by: "the device's saved random hardware id, looked up: the lookup is the check", reason: "runs before a session exists; returns names only, no join code" },
  "session/resume/route.ts": { by: "the device's hardware id and family, compared in the handler", reason: "issues the session it is asked for; requiring one would be circular" },

  // Restore-from-backup on a fresh install: the browser has no session yet and
  // cannot get one, because the family it would belong to is what this route
  // creates. It reads nothing and writes only into a brand-new family with
  // freshly generated ids, so it grants no more than session/create does.
  // Rate-limited for the same reason.
  "import/route.ts": { by: "nothing: it writes only into a brand-new family", reason: "creates a new family; a fresh install has no session yet" },
  "import/archive/route.ts": { by: "verifySession, once a family exists", reason: "restores a family from a backup archive: on a fresh install there is no session yet; once a family exists it requires one itself" },

  // A single boolean — "does any family exist here?" — asked by /join to tell
  // a fresh install from one with families, before any session can exist.
  "setup/status/route.ts": { by: "nothing: public", reason: "one boolean, needed before a session can exist" },

  // OAuth for assistants (RFC-010). The assistant's browser tab has no
  // session yet; this only validates and parks a 10-minute pending request.
  // Approval happens in /api/oauth/consent, behind requireSession.
  "oauth/authorize/route.ts": { by: "nothing: it validates and parks a request", reason: "validates and parks a pending request; grants nothing" },
  // RFC 7591 registration is anonymous by definition.
  "oauth/register/route.ts": { by: "nothing: public by RFC 7591, rate-limited", reason: "rate-limited, writes one bounded row describing a client" },
  // The credential is in the body: code + PKCE verifier, or a refresh token.
  "oauth/token/route.ts": { by: "the code and PKCE verifier, or the refresh token, checked by the OAuth store", reason: "OAuth token endpoint; authenticates by code+verifier or refresh token" },
};

/**
 * `/api/cron/*` is privileged and sessionless by nature — Ofelia calls it from
 * outside any browser. It is not on the allowlist above because it is checked
 * harder, below: every one of them must present CRON_SECRET.
 */
const CRON_PREFIX = "cron/";

/**
 * The auth boundaries a privileged route may sit behind.
 *
 * `requireSession` is the browser one — a person at a screen. `withIntegrationAuth`
 * is the machine one added for the Integration API (RFC-001 §4): a token with
 * explicit scopes, not a family member. They are different boundaries with
 * different credentials, and a route must be behind exactly one of them.
 *
 * Adding to this list is how you widen what counts as authenticated, so it
 * should stay short and each entry should be a function that *cannot* be
 * called without actually authorising — `withIntegrationAuth` takes the
 * handler as a callback for that reason, so a route cannot call it and then
 * ignore the result.
 */
const AUTH_BOUNDARIES = ["requireSession", "withIntegrationAuth"];

/**
 * The third boundary: the cron secret.
 *
 * `/api/cron/*` is checked separately below, on the assumption that a
 * sessionless privileged route lives under that prefix. /api/attention/simulate
 * broke the assumption — it is called on demand rather than on a schedule, so
 * it does not belong under cron/, but it is gated on the same shared secret and
 * is no less guarded for sitting elsewhere.
 *
 * Matched on the call and on returning its refusal (lib/cron-auth.ts), rather
 * than the mention: a route that merely names CRON_SECRET, or calls the check
 * and ignores the answer, would otherwise pass by talking about the boundary
 * instead of standing behind it.
 */
const CRON_GUARD = /const\s+(\w+)\s*=\s*await\s+requireCronAuth\s*\(\s*request\s*\)\s*;\s*if\s*\(\s*\1\s*\)\s*return\s+\1\s*;/;
function behindCronSecret(source: string): boolean {
  return CRON_GUARD.test(source);
}

/**
 * Guarded means every exported handler calls a boundary — in its own body or
 * through a function in the same file it calls. Comments and strings don't
 * count: a route that only *mentions* requireSession, or guards its GET and
 * not its POST, is not guarded (e2e/helpers/route-source.ts).
 */
const GUARD_CALL = new RegExp(`(?:^|[^\\w$.])(?:${AUTH_BOUNDARIES.join("|")})\\s*\\(`);

function regionGuarded(v: Views, r: Region): boolean {
  return GUARD_CALL.test(v.code.slice(r.start, r.end)) || behindCronSecret(v.noComments.slice(r.start, r.end));
}

/**
 * Handlers that call a boundary on some requests only, on purpose: the rest
 * of what they do needs no session, or is checked by a credential of its own.
 * Keyed `route#METHOD`, a decision with its argument, like PUBLIC_HANDLERS.
 */
const CONDITIONAL_GUARD_BY_DESIGN: Record<string, Protection> = {
  // The language switcher on /join sets a cookie before anyone has a session;
  // writing the family's stored language happens only inside the branch that
  // requires the session and matches its family.
  "locale/route.ts#POST": { by: "requireSession, on the branch that writes the family's language", checks: ["requireSession"], publicAnswer: true, reason: "the cookie half is public by design; the family write sits inside the session branch" },
  // The desktop app's radar reports with the dashboard's session; the
  // presence sensor with a bearer token compared in constant time. A request
  // takes exactly one of the two paths, and each is checked.
  "presence/route.ts#POST": { by: "requireSession on the cookie path, tokensMatch on the token path", checks: ["requireSession", "tokensMatch"], before: ["presenceSensorToken"], reason: "session cookie path or the sensor's bearer token; each is checked" },
};

/**
 * The handlers of a file and whether each one is guarded: it calls a boundary
 * where every request reaches it, not inside an `if` or behind a `&&`. Reader
 * mode called requireSession only `if (familyId)`, which a search for the
 * call was satisfied by while a request without a family id went unchecked.
 * A handler in CONDITIONAL_GUARD_BY_DESIGN only has to call one somewhere.
 */
function guardedHandlers(source: string, rel = ""): Array<{ method: string; ok: boolean }> {
  const loose = handlersWhere(source, regionGuarded);
  return handlersCallingUnconditionally(source, GUARD_CALL, (v, r) => behindCronSecret(v.noComments.slice(r.start, r.end))).map((h, i) => ({
    method: h.method,
    ok: h.ok || (`${rel}#${h.method}` in CONDITIONAL_GUARD_BY_DESIGN && loose[i]?.method === h.method && loose[i].ok),
  }));
}

/**
 * Single handlers that are reachable without a session while the rest of
 * their file is not. Keyed `route#METHOD`, so the exemption cannot spread to
 * a handler added beside it later. Same rule as PUBLIC_BY_DESIGN: a decision
 * with its argument written down.
 */
const PUBLIC_HANDLERS: Record<string, Protection> = {
  // The subscribe link calendar apps poll. They keep no cookie; the link's
  // own 24-byte token, compared in constant time, is the credential. The
  // POST beside it, which rotates that token, is behind requireSession.
  "calendar/feed/route.ts#GET": { by: "the feed token, compared with timingSafeTokenEqual", checks: ["timingSafeTokenEqual"], before: ["getStoredSecrets"], reason: "calendar subscription; authenticates by the family's random feed token" },
};

function guarded(source: string, rel = ""): boolean {
  const handlers = guardedHandlers(source, rel);
  return handlers.length > 0 && handlers.every((h) => h.ok || `${rel}#${h.method}` in PUBLIC_HANDLERS);
}

function routeFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      // Deliberately NOT filtered on "[" — the routes this exists for are the
      // static ones.
      else if (entry === "route.ts") found.push(full);
    }
  };
  walk(root);
  return found;
}

const ROOT = join(__dirname, "..", "src", "app", "api");

test("every privileged API route requires a session", () => {
  const files = routeFiles(ROOT);

  // If this ever finds nothing, the walk is broken, not the codebase.
  expect(files.length).toBeGreaterThan(50);

  const unguarded: string[] = [];

  for (const file of files) {
    const rel = file.slice(ROOT.length + 1);
    if (rel.startsWith(CRON_PREFIX)) continue;
    if (rel in PUBLIC_BY_DESIGN) continue;

    const source = readFileSync(file, "utf8");
    if (!PRIVILEGED.some((needle) => source.includes(needle))) continue;
    if (!guarded(source, rel)) unguarded.push(rel);
  }

  expect(unguarded).toEqual([]);
});

test("a route that still takes family_id checks it against the session", () => {
  // Requiring a session is half the job. A session for family A must not be
  // able to export family B, so any route that reads a family id out of the
  // request has to compare the two — familyMatchesSession is that comparison.
  const takesFamilyId =
    /family_id|familyId|familyIdFrom/;

  // Routes that call requireSession but legitimately never read a family id
  // from the request: they either use the session's own family, or act on
  // nothing family-scoped at all.
  const NO_FAMILY_ID_IN_REQUEST = new Set([
    // The desktop app's PIN prompt (RFC-025 §5.4): the regex matches the
    // local `familyId`, which is auth.session.familyId; the request carries
    // the PIN only.
    "desktop/pin/route.ts",
    // Notifications in the desktop app (RFC-025 §14): the regex matches the
    // local `familyId`, which is auth.session.familyId; the requests carry
    // nothing but `wait` (desktop-notifications.spec.ts holds them to it).
    "desktop/notifications/route.ts",
    "desktop/notifications/inbox/route.ts",
    // Keeping a web picture on this server: the regex matches the `family_id`
    // column the row is read under and the local `familyId`, both from
    // auth.session.familyId; the request carries a row id and a kind only.
    "recipes/keep-image/route.ts",
    // Importing birthdays from contacts (#625): the regex matches the local
    // `familyId`, which is auth.session.familyId; the body carries birthdays
    // only (contacts-import.spec.ts holds it to that).
    "birthdays/import/route.ts",
    // Birthdays from Google Contacts (#625): `familyId` is auth.session.familyId;
    // the requests carry the switch and the label only.
    "google/contacts/route.ts",
    // Layouts (webapp/src/lib/layouts): the regex matches the `family_id`
    // column each query is scoped by and the local `familyId`, both from
    // auth.session.familyId; the requests carry layout and device ids only.
    "layouts/route.ts",
    "layouts/[id]/route.ts",
    "layouts/[id]/duplicate/route.ts",
    "layouts/defaults/route.ts",
    // The auto-updater's status (RFC-023 §4.11.4): the regex matches the
    // local `familyId` the operator check is called with, from
    // auth.session.familyId; the requests carry an action only.
    "update-status/route.ts",
    // Whether the compose file is outdated (RFC-023 §4.6): the regex matches
    // auth.session.familyId, passed to the same operator check; the request
    // carries nothing.
    "compose-revision/route.ts",
    // The database folder a PostgreSQL upgrade kept (RFC-024 §4.3): the regex
    // matches auth.session.familyId, passed to the operator check and the PIN
    // check; the request carries the PIN only (e2e/aio-old-database.spec.ts
    // shows a family_id in the body is ignored).
    "old-database/route.ts",
    // The all-in-one image's scheduled backups: the same operator and PIN
    // checks with auth.session.familyId; the requests carry an action, a PIN
    // and a schedule, and the download a one-time token issued to that same
    // family (e2e/scheduled-backup.spec.ts).
    "scheduled-backup/route.ts",
    "scheduled-backup/download/route.ts",
    "devices/[id]/layout/route.ts",
    // The family's shop prices: the regex matches the `family_id` column the
    // setting is written under, from auth.session.familyId; the request carries
    // item ids and prices only.
    "creatures/shop-prices/route.ts",
    // How many points each stage needs: the same, the request carries the numbers only.
    "creatures/growth/route.ts",
    // The trivia questions: the regex matches the `family_id` column the
    // family's screensaver setting is read under, from
    // auth.session.familyId; the request carries a count only.
    "trivia/route.ts",
    // The install's first-run settings (RFC-024 §8): the same operator
    // check, with auth.session.familyId; the requests carry values only.
    "setup/instance/route.ts",
    // Answers "do I have a session, and for whom" — the family is the reply.
    "session/token/route.ts",
    // Deletes the caller's own push subscription, scoped to session.familyId.
    "notifications/unsubscribe/route.ts",
    // Devices that need push turned on again after a key change (RFC-023
    // §6.4): the regex matches the `family_id` column both queries and the
    // dismiss are scoped by, from auth.session.familyId; GET carries nothing,
    // POST an action only.
    "notifications/push-reset/route.ts",
    // Fetches a URL the user typed and reports what came back. No family.
    "calendar/test-ics/route.ts",
    // Searches the shared catalog and the web. No family-owned rows.
    "pocket-money/goal-image-search/route.ts",
    // Manages integration tokens. The regex matches the `family_id` COLUMN in
    // its queries, but the value only ever comes from session.session.familyId
    // — the route never reads a family id out of the request, which is the
    // property this test is protecting.
    "integration-tokens/route.ts",
    // Assistant consent (RFC-010 §3.5). The regex matches the local
    // `familyId` variable the handler builds from `auth.session.familyId` and
    // then threads through approve/deny, but the request itself carries only
    // an opaque authorization-request id — never a family id to compare.
    "oauth/consent/route.ts",
    // The "Allow AI assistants" switch (RFC-010). The regex matches the
    // `family_id` column it writes and the local `familyId`, both taken from
    // auth.session.familyId; the request body carries only `enabled`.
    "assistants/route.ts",
    // "Trust this assistant": the regex matches the `family_id` column the
    // UPDATE is scoped by and the local `familyId`, both from
    // auth.session.familyId; the request carries a token id (path) and
    // `{ trusted, pin }`, never a family id.
    "assistants/[id]/trust/route.ts",
    // Sensitive assistant actions awaiting a person (RFC-011 §4.3). The
    // regex matches the local `familyId` destructured from auth.session; the
    // request carries only a request id (path) and `{ decision, pin }`.
    "assistant-actions/route.ts",
    "assistant-actions/[id]/route.ts",
    // WebRTC signalling. Same shape: the request names a camera_id, and the
    // family it is looked up against comes from the session. Deliberately
    // given no family_id parameter — this route resolves a camera to an RTSP
    // URL with the camera's password in it, so "whose cameras" is not a
    // question the caller gets to answer.
    "cameras/webrtc/route.ts",
    // The family's holiday region (RFC-014 §4.2). The regex matches the
    // `family_id` column it writes and the local `familyId`, both taken from
    // auth.session.familyId; the body carries only `{ code }`.
    "holidays/region/route.ts",
    // Rotating the join code. The regex matches the local `familyId` taken
    // from auth.session.familyId; the body carries only `{ ttl_hours }`.
    "family/join-code/route.ts",
    // The school-holiday sync switch and its picker (RFC-014 §5). The regex
    // matches the local `familyId`, taken from auth.session.familyId; the
    // body carries only `{ enabled, region, group }` and the query only
    // `subdivision` -- an OpenHolidays code, never a family.
    "school-holidays/sync/route.ts",
    "school-holidays/options/route.ts",
    // Rewards bought with task points (#349; core since RFC-017). The regex
    // matches the `family_id` column and the `familyId` argument, both taken
    // from auth.session.familyId; the requests carry only ids, a reward's
    // fields and `{ status }` / `{ person_id, reward_id }` -- never a family id.
    "rewards/route.ts",
    "rewards/[id]/route.ts",
    "rewards/redemptions/[id]/route.ts",
    "rewards/redemptions/route.ts",
    // A child's creature (RFC-017). Same shape: the family is
    // auth.session.familyId; the request carries a person id (path or body)
    // and the creature's fields. A `family_id` a body still sends is accepted
    // and ignored (lib/creatures/rules.ts), never compared or used.
    "creatures/route.ts",
    "creatures/[personId]/route.ts",
    // The shop (RFC-017 §5): the family is auth.session.familyId, handed to
    // purchase_person_point_item(); the request carries a person id (path)
    // and `{ item_id }`.
    "creatures/[personId]/purchases/route.ts",
    // A parent's refund: the family is auth.session.familyId, handed to
    // refund_person_point_purchase(); the request carries a purchase id.
    "creatures/purchases/[id]/route.ts",
    // A parent's points by hand (#349): the family is auth.session.familyId,
    // handed to adjust_person_points() / remove_person_point_adjustment();
    // the request carries `{ person_id, points, note }` or an adjustment id.
    "points/adjustments/route.ts",
    "points/adjustments/[id]/route.ts",
    // The old path of a child's reward request, kept one release (RFC-017):
    // the account is looked up in auth.session.familyId; the body carries
    // only `{ reward_id }`.
    "pocket-money/accounts/[id]/redemptions/route.ts",
    // Who a device belongs to (RFC-017 §8.2). The regex matches the local
    // `familyId`, taken from auth.session.familyId, which both the device and
    // the person are looked up in; the body carries only `{ person_id }`
    // (lib/device-owner.ts refuses any other field).
    "devices/[id]/route.ts",
    // A wall screen's display rules (RFC-025 §7.2): the same shape, the device
    // is looked up in auth.session.familyId; the body carries only
    // `{ display_policy }` (lib/desktop-display-policy.ts checks its fields).
    "devices/[id]/display/route.ts",
    // Whether a device is a wall screen: the same shape, the device is looked
    // up in auth.session.familyId; the body carries only `{ is_kiosk }`.
    "devices/[id]/kiosk/route.ts",
    "screen/route.ts",
    // The weather routes and the city search (the Weather widget, its map
    // and Settings -> Weather): the regex matches auth.session.familyId, whose
    // OpenWeatherMap key they use; the requests carry a place, never a family.
    "weather/route.ts",
    "weather/forecast/route.ts",
    "weather/map/route.ts",
    "weather/tile/[layer]/[z]/[x]/[y]/route.ts",
    "cities/route.ts",
    // Presence takes a device id, then looks it up with the family id from
    // the session. The request never supplies a family id.
    "presence/route.ts",
    // The family's install keys (RFC-023 §4.4). The regex matches the
    // `familyId` of auth.session, the only family the route acts on; the
    // body carries a key name and its values, never a family id.
    "settings/keys/route.ts",
    // "Is Google set up here": the regex matches auth.session.familyId, whose
    // OAuth client it asks about; the request is a bare GET.
    "google/configured/route.ts",
    // The live-updates stream. The regex matches the local `familyId`, taken
    // from auth.session.familyId, which the hub filters on; the request is a
    // bare GET with nothing but the session cookie
    // (e2e/realtime-change-feed.spec.ts pins that it reads no family id).
    "realtime/route.ts",
  ]);

  const missing: string[] = [];

  for (const file of routeFiles(ROOT)) {
    const rel = file.slice(ROOT.length + 1);
    if (NO_FAMILY_ID_IN_REQUEST.has(rel)) continue;

    const source = readFileSync(file, "utf8");
    if (!source.includes("requireSession")) continue;
    if (!takesFamilyId.test(source)) continue;
    if (!source.includes("familyMatchesSession")) missing.push(rel);
  }

  expect(missing).toEqual([]);
});

test("every cron route presents CRON_SECRET", () => {
  const crons = routeFiles(ROOT).filter((f) =>
    f.slice(ROOT.length + 1).startsWith(CRON_PREFIX),
  );

  expect(crons.length).toBeGreaterThan(5);

  // Every exported handler goes through lib/cron-auth.ts, which compares in
  // constant time and counts wrong secrets; none checks the secret itself.
  const unguarded = crons
    .flatMap((f) => {
      const source = readFileSync(f, "utf8");
      const rel = f.slice(ROOT.length + 1);
      const own = /process\.env\.CRON_SECRET|Bearer \$\{/.test(views(source).noComments) ? [`${rel}: compares the secret itself`] : [];
      const bare = handlersWhere(source, (v, r) => behindCronSecret(v.noComments.slice(r.start, r.end)))
        .filter((h) => !h.ok)
        .map((h) => `${rel}#${h.method}: no requireCronAuth`);
      return [...own, ...bare];
    });

  expect(unguarded).toEqual([]);
});

test("each single-handler exemption names a handler that exists and needs it", () => {
  // Stale or unnecessary entries read as decisions while protecting nothing.
  const wrong: string[] = [];
  for (const key of Object.keys(PUBLIC_HANDLERS)) {
    const [rel, method] = key.split("#");
    let source: string;
    try {
      source = readFileSync(join(ROOT, rel), "utf8");
    } catch {
      wrong.push(`${key}: no such route`);
      continue;
    }
    const handler = guardedHandlers(source, rel).find((h) => h.method === method);
    if (!handler) wrong.push(`${key}: no such handler`);
    else if (handler.ok) wrong.push(`${key}: already guarded`);
  }
  expect(wrong).toEqual([]);
});

test("the public allowlist names routes that exist", () => {
  // An allowlist entry for a route that has been renamed or deleted is worse
  // than useless: it reads as a considered decision while protecting nothing,
  // and hides the fact that the real route is no longer covered by it.
  const present = new Set(routeFiles(ROOT).map((f) => f.slice(ROOT.length + 1)));
  const stale = Object.keys(PUBLIC_BY_DESIGN).filter((rel) => !present.has(rel));

  expect(stale).toEqual([]);
});

test("the allowlist is the only thing keeping those routes out of the scan", () => {
  // Guards against the scan quietly going vacuous — if PRIVILEGED stopped
  // matching, or the walk stopped finding files, the first test would pass
  // with an empty list and nothing would say so. Run the same scan with the
  // allowlist emptied: the routes that are public on purpose must be exactly
  // what comes back.
  const flagged = routeFiles(ROOT)
    .map((f) => f.slice(ROOT.length + 1))
    .filter((rel) => !rel.startsWith(CRON_PREFIX))
    .filter((rel) => {
      const source = readFileSync(join(ROOT, rel), "utf8");
      return PRIVILEGED.some((needle) => source.includes(needle)) && !guarded(source, rel);
    });

  expect(flagged.sort()).toEqual(Object.keys(PUBLIC_BY_DESIGN).sort());
});

/**
 * The second kind of route that needs a session: one that makes the server
 * fetch something.
 *
 * The scan above looks for routes reaching the database, and it was right
 * about every one it found. It never looked at /api/recipes/import or
 * /api/news/discover, which touch no table at all — they take a URL from the
 * request body and fetch it. Without a session, that is a fetch proxy anyone
 * who can reach the server may use, from inside whatever network the server
 * sits in. The address check in lib/safe-fetch narrows what it can reach; it
 * is not a reason to answer strangers.
 *
 * So: a route that uses `safeFetch` (whose whole purpose is fetching a URL
 * from outside), or calls `fetch(` with anything but a constant string, is
 * an outbound route, and must be behind one of the boundaries above or be
 * listed here with the reason it may answer anyone.
 */
const PUBLIC_FIXED_HOST_FETCH: Record<string, Protection> = {
  // Each of these builds its URL from a compiled-in host; the request decides
  // at most a path segment or a query value on that host, never where the
  // request goes, and none spends a key or quota of the household's.
  //
  // Not here, deliberately: the weather routes (current, forecast, map, map
  // tiles, city search) and the quote routes (quote, chart, search). They
  // spend the household's OpenWeatherMap key, or ask Yahoo on its behalf, and
  // no screen calls them before it has joined (the join screen shows no
  // weather or quotes), so they require a session. The attention board's rain
  // signal, which runs on the server's schedule without one, asks the
  // provider directly (lib/attention/external-signals.ts).
  "bring/catalog/route.ts": { by: "nothing: a fixed host", reason: "web.getbring.com only; the request picks the catalogue's locale" },
  "changelog/route.ts": { by: "nothing: a fixed host", reason: "api.github.com, the project's own releases; nothing from the request" },
  "version-check/route.ts": { by: "nothing: a fixed host", reason: "api.github.com, the project's own latest release; nothing from the request" },
  "recipes/search/route.ts": { by: "nothing: a fixed host", reason: "chefkoch.de only; the request supplies the search text and paging" },
};

/** `fetch(` as a call of its own or on a global object, not `handler.fetch(`. */
const FETCH_CALL = /(?:^|[^.\w$]|(?:globalThis|global|window|self)\.)fetch\s*\(/g;
/** A first argument that is a plain string, not built from anything. */
const CONSTANT_ARG = /^\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`$]*`)\s*[,)]/;
/**
 * Everything else that opens a connection: safeFetch itself, undici, and
 * Node's own clients — by namespace call or by import.
 */
const OTHER_OUTBOUND = [
  /(?:^|[^\w$.])safeFetch\b/,
  /\b(?:https?)\s*\.\s*(?:get|request)\s*\(/,
  /\b(?:net|tls)\s*\.\s*(?:connect|createConnection)\s*\(/,
];
// yahoo-finance2 is a client for Yahoo's quote service: importing it is
// fetching from it.
const OUTBOUND_MODULE = /(?:from\s*|require\s*\(\s*|import\s*\(\s*)["'](?:(?:node:)?(?:undici|http|https|net|tls|dgram)|yahoo-finance2)["']/;
/**
 * A function that takes its fetch as a parameter defaulting to the global one
 * (`fetchImpl: typeof fetch = fetch`, lib/weather-provider.ts): it calls the
 * parameter, which FETCH_CALL cannot see, and the network all the same.
 */
const INJECTED_FETCH = /=\s*(?:globalThis\.)?fetch\s*[,)]/;

/**
 * In a lib, `node:net` is mostly imported for isIP (lib/rate-limit.ts,
 * lib/client-ip.ts); a connection it opens is still caught by OTHER_OUTBOUND.
 */
const LIB_OUTBOUND_MODULE = /(?:from\s*|require\s*\(\s*|import\s*\(\s*)["'](?:(?:node:)?(?:undici|http|https|tls)|yahoo-finance2)["']/;

function fetchesOutbound(source: string, modules: RegExp = OUTBOUND_MODULE): boolean {
  const v = views(source);
  // Module names live in strings, so look for them where strings are kept.
  if (modules.test(v.noComments)) return true;
  if (OTHER_OUTBOUND.some((re) => re.test(v.code))) return true;
  if (INJECTED_FETCH.test(v.code)) return true;
  for (const m of v.code.matchAll(FETCH_CALL)) {
    const rest = v.noComments.slice(m.index! + m[0].length);
    if (!CONSTANT_ARG.test(rest)) return true;
  }
  return false;
}

const LIB = join(__dirname, "..", "src", "lib");

/** The `@/lib/...` modules a source imports, resolved to files. */
function libImports(source: string): string[] {
  const found: string[] = [];
  for (const m of views(source).noComments.matchAll(/(?:from\s*|import\s*\(\s*)["']@\/lib\/([^"']+)["']/g)) {
    for (const candidate of [`${m[1]}.ts`, `${m[1]}.tsx`, `${m[1]}/index.ts`]) {
      const file = join(LIB, candidate);
      try {
        if (statSync(file).isFile()) {
          found.push(file);
          break;
        }
      } catch {
        // not this one
      }
    }
  }
  return found;
}

/**
 * Whether a route makes the server fetch something: in its own code, or in a
 * lib module it imports directly. The weather and quote routes did all their
 * fetching in lib/weather-provider.ts and lib/stonks/yahoo.ts, so a scan of
 * the route file alone never saw them and never asked them for a session.
 * One level deep: a route that reaches the network through a chain of libs
 * is not seen, which the named checks below cover for the ones that matter.
 */
function routeFetchesOutbound(source: string): boolean {
  return fetchesOutbound(source) || libImports(source).some((file) => fetchesOutbound(readFileSync(file, "utf8"), LIB_OUTBOUND_MODULE));
}

function unguardedOutbound(): string[] {
  return routeFiles(ROOT)
    .map((f) => f.slice(ROOT.length + 1))
    .filter((rel) => {
      const source = readFileSync(join(ROOT, rel), "utf8");
      return routeFetchesOutbound(source) && !guarded(source, rel);
    });
}

/**
 * Routes the lib-level scan finds that fetch, or import a lib that does, and
 * answer before any session can exist because the protocol says so. Also
 * public in PUBLIC_BY_DESIGN; listed again here because fetching is the
 * further question.
 */
const PUBLIC_OUTBOUND_BY_PROTOCOL: Record<string, Protection> = {
  // A client id may be the URL of the client's metadata document (OAuth
  // client ID metadata documents); the assistant has no session yet. Fetched
  // through safeFetch, bounded in size and time, cached, and rate-limited.
  "oauth/authorize/route.ts": { by: "nothing: before any session can exist", reason: "fetches an OAuth client's metadata document through safeFetch, before any session can exist" },
  // Imports lib/oauth/clients.ts to parse a registration; the fetch in that
  // module is resolveClient's, which this route does not call.
  "oauth/register/route.ts": { by: "nothing: it fetches nothing", reason: "imports the OAuth clients module for parsing only; fetches nothing" },
};

test("every API route that fetches a non-constant URL requires a session", () => {
  const unguarded = unguardedOutbound().filter((rel) => !(rel in PUBLIC_FIXED_HOST_FETCH) && !(rel in PUBLIC_OUTBOUND_BY_PROTOCOL));
  expect(unguarded).toEqual([]);
});

test("the fixed-host allowlist is exactly what the outbound scan finds", () => {
  // Same reasoning as the allowlist check above: an entry for a route that no
  // longer fetches, or no longer exists, reads as a decision while deciding
  // nothing. And the scan must find them, or it has gone vacuous.
  expect(unguardedOutbound().sort()).toEqual([...Object.keys(PUBLIC_FIXED_HOST_FETCH), ...Object.keys(PUBLIC_OUTBOUND_BY_PROTOCOL)].sort());
  for (const rel of Object.keys(PUBLIC_OUTBOUND_BY_PROTOCOL)) expect(PUBLIC_BY_DESIGN, rel).toHaveProperty([rel]);
});

test("no allowlisted fixed-host route uses safeFetch", () => {
  // safeFetch exists for URLs that come from outside. A route using it is, by
  // its own admission, not fetching a fixed host, so it cannot be on that list.
  const misfiled = Object.keys(PUBLIC_FIXED_HOST_FETCH).filter((rel) =>
    /(?:^|[^\w$.])safeFetch\b/.test(views(readFileSync(join(ROOT, rel), "utf8")).code),
  );
  expect(misfiled).toEqual([]);
});

test("the outbound scan tells a built URL from a constant one", () => {
  // The scan is a regex over source; pin what it does so it cannot drift
  // into flagging nothing.
  expect(fetchesOutbound('await fetch(url, { method: "GET" })')).toBe(true);
  expect(fetchesOutbound("await fetch(`https://x.example/${id}`)")).toBe(true);
  expect(fetchesOutbound("await globalThis.fetch(target)")).toBe(true);
  expect(fetchesOutbound('import { safeFetch } from "@/lib/safe-fetch";')).toBe(true);
  expect(fetchesOutbound('await fetch("https://api.example.com/v1")')).toBe(false);
  expect(fetchesOutbound("await fetch(`https://api.example.com/v1`, {})")).toBe(false);
  expect(fetchesOutbound("return handler.fetch(request, opts)")).toBe(false);
  expect(fetchesOutbound("const prefetch = (x) => x;")).toBe(false);
  expect(fetchesOutbound("await global.fetch(u)")).toBe(true);
  expect(fetchesOutbound("await window.fetch(u)")).toBe(true);
  expect(fetchesOutbound("await self.fetch(u)")).toBe(true);
  expect(fetchesOutbound('import { request } from "undici";')).toBe(true);
  expect(fetchesOutbound('import https from "node:https";')).toBe(true);
  expect(fetchesOutbound("http.get(target, cb)")).toBe(true);
  expect(fetchesOutbound("https.request(opts)")).toBe(true);
  expect(fetchesOutbound("net.connect(port, host)")).toBe(true);
  // A fetch handed in as a parameter that defaults to the global one is a fetch.
  expect(fetchesOutbound("async function get(u, fetchImpl = fetch) { return fetchImpl(u); }")).toBe(true);
  expect(fetchesOutbound('import YahooFinance from "yahoo-finance2";')).toBe(true);
  // Words in comments and strings are not code.
  expect(fetchesOutbound("// this route used to call safeFetch(url)")).toBe(false);
  expect(fetchesOutbound("/* fetch(url) */ const a = 1;")).toBe(false);
  expect(fetchesOutbound('const hint = "call fetch(url) yourself";')).toBe(false);
});

test("a route that fetches through a lib is seen as fetching", () => {
  // The weather and quote routes never called fetch themselves: the request
  // left through lib/weather-provider.ts and lib/stonks/yahoo.ts, so the scan
  // above missed them, and they answered without a session.
  for (const rel of ["weather/route.ts", "weather/forecast/route.ts", "stonks/quote/route.ts", "stonks/chart/route.ts", "stonks/search/route.ts"]) {
    expect(routeFetchesOutbound(readFileSync(join(ROOT, rel), "utf8")), rel).toBe(true);
  }
  // And a lib that only reads the database or an address does not count.
  expect(routeFetchesOutbound('import { createAdminClient } from "@/lib/db/server";\nimport { rateLimit } from "@/lib/rate-limit";')).toBe(false);
});

test("guarded means every handler calls a boundary, not that the file mentions one", () => {
  const ok = `
    export async function GET(request) {
      const auth = await requireSession(request);
      if (!auth.ok) return auth.response;
      return Response.json(1);
    }`;
  const viaHelper = `
    async function authorise(request) { return requireSession(request); }
    export async function POST(request) {
      const auth = await authorise(request);
      return Response.json(auth);
    }`;
  const mentionOnly = `
    // Deliberately not behind requireSession: see below.
    export async function GET(request) { return Response.json(1); }`;
  const stringOnly = `
    export async function GET() { return Response.json({ note: "requireSession(request)" }); }`;
  const oneOfTwo = `
    export async function GET(request) {
      const auth = await requireSession(request);
      if (!auth.ok) return auth.response;
      return Response.json(1);
    }
    export async function POST(request) {
      const { u } = await request.json();
      return fetch(u);
    }`;
  const aliased = `
    async function handle(request) {
      const auth = await requireSession(request);
      return Response.json(auth);
    }
    export { handle as GET, handle as POST };`;
  expect(guarded(ok)).toBe(true);
  expect(guarded(viaHelper)).toBe(true);
  expect(guarded(aliased)).toBe(true);
  expect(guarded(mentionOnly)).toBe(false);
  expect(guarded(stringOnly)).toBe(false);
  expect(guarded(oneOfTwo)).toBe(false);
});

test("each conditional-guard exemption names a handler that needs it", () => {
  // An entry for a handler that is now guarded on every request, or that no
  // longer calls a boundary at all, reads as a decision while deciding nothing.
  const wrong: string[] = [];
  for (const key of Object.keys(CONDITIONAL_GUARD_BY_DESIGN)) {
    const [rel, method] = key.split("#");
    const source = readFileSync(join(ROOT, rel), "utf8");
    const strict = handlersCallingUnconditionally(source, GUARD_CALL).find((h) => h.method === method);
    const loose = handlersWhere(source, regionGuarded).find((h) => h.method === method);
    if (!strict || !loose) wrong.push(`${key}: no such handler`);
    else if (strict.ok) wrong.push(`${key}: already guarded on every request`);
    else if (!loose.ok) wrong.push(`${key}: calls no boundary at all`);
  }
  expect(wrong).toEqual([]);
});

test("a boundary called only on some requests does not guard the handler", () => {
  // Reader mode's shape: the call is in the handler, inside an `if`.
  const onlyWithFamily = `
    export async function GET(request: NextRequest): Promise<Response> {
      const familyId = request.nextUrl.searchParams.get("family_id");
      if (familyId) {
        const auth = await requireSession(request);
        if (!auth.ok) return auth.response;
      }
      return fetch(request.nextUrl.searchParams.get("url"));
    }`;
  const braceless = `
    export async function GET(request) {
      if (request.headers.get("x")) await requireSession(request);
      return fetch(u);
    }`;
  const shortCircuit = `
    export async function GET(request) {
      const auth = request.headers.get("x") && (await requireSession(request));
      return fetch(u);
    }`;
  const ternary = `
    export async function GET(request) {
      const auth = flag ? await requireSession(request) : null;
      return fetch(u);
    }`;
  const inElse = `
    export async function GET(request) {
      if (demo) { return Response.json(1); } else { await requireSession(request); }
      return fetch(u);
    }`;
  const inCatch = `
    export async function GET(request) {
      try { work(); } catch (e) { await requireSession(request); }
      return fetch(u);
    }`;
  const inCallback = `
    export async function GET(request) {
      const later = async () => { await requireSession(request); };
      return fetch(u);
    }`;
  const helperCalledConditionally = `
    async function authorise(request) { return requireSession(request); }
    export async function GET(request) {
      if (request.nextUrl.searchParams.get("family_id")) await authorise(request);
      return fetch(u);
    }`;
  for (const [name, source] of Object.entries({ onlyWithFamily, braceless, shortCircuit, ternary, inElse, inCatch, inCallback, helperCalledConditionally })) {
    expect(guarded(source), name).toBe(false);
  }

  // Unconditional shapes stay guarded.
  const inTry = `
    export async function POST(request: NextRequest) {
      try {
        const auth = await requireSession(request);
        if (!auth.ok) return auth.response;
        return Response.json(1);
      } catch { return Response.json(2); }
    }`;
  const typedArrow = `
    export const GET = async (request: NextRequest): Promise<Response> => {
      const auth = await requireSession(request);
      if (!auth.ok) return auth.response;
      return fetch(u);
    };`;
  const integration = `
    export async function GET(request: NextRequest) {
      return withIntegrationAuth(request, "read", async (ctx) => { return Response.json(ctx); });
    }`;
  expect(guarded(inTry), "inTry").toBe(true);
  expect(guarded(typedArrow), "typedArrow").toBe(true);
  expect(guarded(integration), "integration").toBe(true);
});

test("every Integration API handler answers only through withIntegrationAuth", () => {
  // The scan above reaches an Integration API route only when the route file
  // itself names a privileged helper; most read through a lib and name none.
  // Their boundary is the token, so check it directly: each exported handler
  // is wrapped, one wrapper per handler, whatever the route reads.
  const v1 = join(ROOT, "integration", "v1");
  const files = routeFiles(v1);
  const rels = files.map((f) => f.slice(v1.length + 1));
  expect(rels.length).toBeGreaterThan(30);
  // Listed so a rename cannot drop them from the walk unnoticed.
  for (const rel of ["family/summary/route.ts", "birthdays/route.ts", "weather/route.ts"]) expect(rels).toContain(rel);

  const unwrapped: string[] = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const handlers = source.match(/^export (async function|const) (GET|POST|PUT|PATCH|DELETE)\b/gm) ?? [];
    const wrapped = source.match(/return withIntegrationAuth\(request,/g) ?? [];
    if (handlers.length === 0 || handlers.length !== wrapped.length) unwrapped.push(file.slice(v1.length + 1));
  }
  expect(unwrapped).toEqual([]);
});

/**
 * Routes the order scan below reaches that the scans above never did: their
 * files name no privileged helper and fetch nothing themselves, but a
 * function they call reads the database. Each has its own mechanism or none.
 */
const ORDER_ONLY: Record<string, Protection> = {
  // The route that answers "do I have a session": its check is the session
  // cookie itself, looked up by checkSession.
  "session/token/route.ts": {
    by: "the session cookie, looked up by checkSession",
    checks: ["checkSession"],
    reason: "the session check itself; requireSession would answer 401 where it must say \"none\"",
  },
  // The MCP endpoint (RFC-010): an assistant's OAuth access token. The gate
  // before it only refuses, when no family has assistants switched on.
  "mcp/route.ts": {
    by: "the assistant's OAuth access token, checked by authenticateMcpRequest",
    checks: ["authenticateMcpRequest"],
    before: ["assistantsGate"],
    reason: "an assistant has no session; its bearer token is the credential",
  },
  // RFC-025 §4, §3.5: the desktop app checks the server it is about to join.
  "desktop/identity/route.ts": {
    by: "nothing: the server's public key, a signature over the caller's challenge, and its signed addresses",
    reason: "runs before the app joins; the key is public and a signature over the caller's random bytes reveals nothing",
  },
};

const SRC = join(__dirname, "..", "src");
const ORDER = new RouteAuthOrder({
  boundaries: AUTH_BOUNDARIES,
  cronBoundary: true,
  // The service-role client is built by createAdminClient; using it is the read.
  clientFactories: ["createAdminClient"],
  directIo: [...PRIVILEGED.filter((n) => n !== "createAdminClient"), "fetch", "safeFetch"],
  resolve: (specifier) => {
    if (!specifier.startsWith("@/")) return null;
    const base = join(SRC, specifier.slice(2));
    for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) {
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // not this one
      }
    }
    return null;
  },
  moduleIo: (file) => {
    const source = readFileSync(file, "utf8");
    return PRIVILEGED.some((needle) => source.includes(needle)) || fetchesOutbound(source, LIB_OUTBOUND_MODULE);
  },
});

/** The protection a handler is listed with, if any. */
function protectionOf(rel: string, method: string): Protection | undefined {
  const key = `${rel}#${method}`;
  return (
    PUBLIC_HANDLERS[key] ??
    CONDITIONAL_GUARD_BY_DESIGN[key] ??
    PUBLIC_BY_DESIGN[rel] ??
    PUBLIC_FIXED_HOST_FETCH[rel] ??
    PUBLIC_OUTBOUND_BY_PROTOCOL[rel] ??
    ORDER_ONLY[rel]
  );
}

/** Handlers that check after (or never before) reading, fetching or answering, as `route#METHOD: why`. */
function checkedLate(rel: string, source: string): string[] {
  const file = join(ROOT, rel);
  const methods = ORDER.check(source, {}, file).map((h) => h.method);
  const mechanisms: Record<string, Mechanism> = {};
  const skip = new Set<string>();
  for (const m of methods) {
    const p = protectionOf(rel, m);
    if (!p) continue;
    if (!p.checks && !p.publicAnswer) skip.add(m);
    else mechanisms[m] = p;
  }
  return ORDER.check(source, mechanisms, file)
    .filter((h) => !h.ok && !skip.has(h.method))
    .map((h) => `${rel}#${h.method}: ${h.why}`);
}

/** In scope: privileged, fetching, or calling something that reads the database or the network. */
function inOrderScope(rel: string, source: string): boolean {
  return PRIVILEGED.some((needle) => source.includes(needle)) || routeFetchesOutbound(source) || ORDER.reaches(source, join(ROOT, rel));
}

test("every handler checks its caller before it reads, fetches or answers", () => {
  // The scans above ask whether each handler calls a boundary on every
  // request. They do not ask WHEN: a handler that returns data, reads the
  // database or fetches upstream and only then calls requireSession passed
  // them. Here each handler's statements are walked in order with the
  // TypeScript parser, and the check (a boundary, the cron secret, or the
  // route's own listed mechanism) must come first.
  const files = routeFiles(ROOT).map((f) => f.slice(ROOT.length + 1));
  const late: string[] = [];
  let scoped = 0;
  for (const rel of files) {
    if (rel.startsWith("integration/v1/")) continue; // every handler is `return withIntegrationAuth(…)`, checked below
    const source = readFileSync(join(ROOT, rel), "utf8");
    if (!inOrderScope(rel, source)) continue;
    scoped++;
    late.push(...checkedLate(rel, source));
  }
  expect(scoped, "the scope has gone vacuous").toBeGreaterThan(150);
  expect(late).toEqual([]);
});

test("each listed mechanism names calls its route makes", () => {
  // An entry whose check was renamed would pass the order scan by checking
  // nothing: the names must still be called in the file.
  const wrong: string[] = [];
  const all: Array<[string, Protection]> = [
    ...Object.entries(PUBLIC_BY_DESIGN),
    ...Object.entries(CONDITIONAL_GUARD_BY_DESIGN),
    ...Object.entries(PUBLIC_HANDLERS),
    ...Object.entries(PUBLIC_FIXED_HOST_FETCH),
    ...Object.entries(PUBLIC_OUTBOUND_BY_PROTOCOL),
    ...Object.entries(ORDER_ONLY),
  ];
  for (const [key, p] of all) {
    const rel = key.split("#")[0];
    let code: string;
    try {
      code = views(readFileSync(join(ROOT, rel), "utf8")).code;
    } catch {
      wrong.push(`${key}: no such route`);
      continue;
    }
    if (!p.by.trim()) wrong.push(`${key}: says nothing about what protects it`);
    for (const name of [...(p.checks ?? []), ...(p.before ?? [])]) {
      if (!new RegExp(`(?:^|[^\\w$.])${name}\\s*\\(`).test(code)) wrong.push(`${key}: never calls ${name}`);
    }
  }
  expect(wrong).toEqual([]);
});

test("each order-only entry is needed", () => {
  // Listed only because the order scan reaches it and it is not behind a boundary.
  const wrong: string[] = [];
  for (const rel of Object.keys(ORDER_ONLY)) {
    const source = readFileSync(join(ROOT, rel), "utf8");
    if (!inOrderScope(rel, source)) wrong.push(`${rel}: outside the order scan`);
    const plain = ORDER.check(source, {}, join(ROOT, rel));
    if (plain.every((h) => h.ok)) wrong.push(`${rel}: already checked first by a boundary`);
  }
  expect(wrong).toEqual([]);
});

test("the order scan fails a handler that answers or reads before its check", () => {
  const late = (source: string, mechanisms: Record<string, Mechanism> = {}) =>
    ORDER.check(source, mechanisms).filter((h) => !h.ok).map((h) => h.method);
  const ok = `
    import { createAdminClient } from "@/lib/db/server";
    export async function GET(request: NextRequest) {
      const id = request.nextUrl.searchParams.get("id");
      if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });
      const supabase = createAdminClient();
      const auth = await requireSession(request);
      if (!auth.ok) return auth.response;
      const { data } = await supabase.from("todos").select("*").eq("family_id", auth.session.familyId);
      return NextResponse.json(data);
    }`;
  expect(late(ok), "validation, building a client, then the check: fine").toEqual([]);

  // 1. An early return of data before the check.
  const earlyReturn = `
    export async function GET(request: NextRequest) {
      const cached = cache.get(request.nextUrl.searchParams.get("family_id"));
      if (cached) return NextResponse.json(cached);
      const auth = await requireSession(request);
      if (!auth.ok) return auth.response;
      return NextResponse.json(await load(auth.session.familyId));
    }`;
  expect(late(earlyReturn)).toEqual(["GET"]);
  expect(guarded(earlyReturn), "the presence scan above lets it through").toBe(true);

  // 2. A second handler without a check.
  const secondHandler = `
    import { createAdminClient } from "@/lib/db/server";
    export async function GET(request: NextRequest) {
      const auth = await requireSession(request);
      if (!auth.ok) return auth.response;
      return NextResponse.json(1);
    }
    export async function DELETE(request: NextRequest) {
      await createAdminClient().from("families").delete().eq("id", request.nextUrl.searchParams.get("id"));
      return NextResponse.json({ ok: true });
    }`;
  expect(late(secondHandler)).toEqual(["DELETE"]);

  // 3. The check after a database call.
  const checkAfterRead = `
    import { createAdminClient } from "@/lib/db/server";
    export async function POST(request: NextRequest) {
      const supabase = createAdminClient();
      const { data } = await supabase.from("settings").select("value").eq("family_id", "x");
      const auth = await requireSession(request);
      if (!auth.ok) return auth.response;
      return NextResponse.json(data);
    }`;
  expect(late(checkAfterRead)).toEqual(["POST"]);
  expect(guarded(checkAfterRead), "the presence scan above lets it through").toBe(true);

  // The same through a helper of the file, an imported read, and an upstream fetch.
  const viaHelper = `
    import { createAdminClient } from "@/lib/db/server";
    async function load(id) { return createAdminClient().from("todos").select("*").eq("family_id", id); }
    export async function GET(request) {
      const rows = await load(request.nextUrl.searchParams.get("family_id"));
      const auth = await requireSession(request);
      return NextResponse.json(rows);
    }`;
  const viaImport = `
    import { loadCustomFeeds } from "@/lib/news-custom-feeds";
    export async function GET(request) {
      const feeds = await loadCustomFeeds(request.nextUrl.searchParams.get("family_id"));
      await requireSession(request);
      return NextResponse.json(feeds);
    }`;
  const fetchFirst = `
    export async function GET(request) {
      const upstream = await fetch(request.nextUrl.searchParams.get("url"));
      const auth = await requireSession(request);
      return upstream;
    }`;
  const inCallback = `
    export async function GET(request) {
      const pages = await Promise.all(urls.map((u) => safeFetch(u)));
      await requireSession(request);
      return NextResponse.json(pages.length);
    }`;
  for (const [name, source] of Object.entries({ viaHelper, viaImport, fetchFirst, inCallback })) {
    expect(late(source), name).toEqual(["GET"]);
  }

  // A check on one branch only does not cover what follows the `if`.
  const oneBranch = `
    export async function GET(request) {
      if (request.headers.get("x")) {
        const auth = await requireSession(request);
        if (!auth.ok) return auth.response;
      }
      return fetch(request.nextUrl.searchParams.get("url"));
    }`;
  expect(late(oneBranch)).toEqual(["GET"]);
  // Both branches checked first: covered.
  const bothBranches = `
    export async function POST(request) {
      if (hasSessionCookie(request.cookies)) {
        const auth = await requireSession(request);
        if (!auth.ok) return auth.response;
      } else {
        if (!tokensMatch(a, b)) return NextResponse.json({ error: "no" }, { status: 401 });
      }
      return NextResponse.json(await createAdminClient().from("x").select("*"));
    }`;
  expect(late(bothBranches, { POST: { checks: ["tokensMatch"] } })).toEqual([]);
  expect(late(bothBranches), "without its mechanism listed").toEqual(["POST"]);

  // A route's own mechanism, and what may come before it.
  const feedToken = `
    export async function GET(request) {
      const stored = await getStoredSecrets(familyId, "calendar_feed");
      if (!timingSafeTokenEqual(token, stored.token)) return new NextResponse("Not found", { status: 401 });
      return new NextResponse(await build(familyId));
    }`;
  expect(late(feedToken, { GET: { checks: ["timingSafeTokenEqual"], before: ["getStoredSecrets"] } })).toEqual([]);
  expect(late(feedToken, { GET: { checks: ["timingSafeTokenEqual"] } }), "the credential read not listed").toEqual(["GET"]);

  // Cron: the call and returning its refusal.
  const cron = `
    export async function POST(request) {
      const denied = await requireCronAuth(request);
      if (denied) return denied;
      return NextResponse.json(await createAdminClient().from("x").select("*"));
    }`;
  expect(late(cron)).toEqual([]);
});
