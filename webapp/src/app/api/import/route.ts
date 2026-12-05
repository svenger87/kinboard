import { NextRequest, NextResponse } from "next/server";
import { CORRELATION_HEADER, logApiError } from "@/lib/api-error";
import crypto from "node:crypto";
import { createAdminClient } from "@/lib/db/server";
import { SECRET_FIELDS, splitSecrets } from "@/lib/integration-secrets";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { restoredSyncSetting } from "@/lib/school-sync/reconcile";
import { withHolidayRegion } from "@/lib/holidays/region";
import { clientIp, hitLimit, hitAnonymousLimit } from "@/lib/rate-limit";
import { generateJoinCode } from "@/lib/join-code";
import { countFamilies, newFamilyRefusal } from "@/lib/family-gate";
import { restorableAvatarStyle } from "@/lib/pocket-money/creatures/styles";
import { restorableLook } from "@/lib/pocket-money/creatures/look";
import {
  creaturesForOldBackup,
  dropOldAccountCreatureColumns,
  dropOldRedemptionAccount,
  personForOldRedemptions,
} from "@/lib/creatures/backup";
import { remapIdsInJson } from "@/lib/backup/remap-json";
import { PHOTO_BUCKET, diskFileAccess, linkPhotoFile, restoredPhotoKey, type DiskFileAccess } from "@/lib/backup/photo-files";
import { archiveFilesFor } from "@/lib/backup/archive-context";
import { filesRoot, isBucket, placeObject, removeObjects, type Bucket } from "@/lib/files/store";
import { verifySession } from "@/lib/session";
import { sessionTokenFrom } from "@/lib/session-cookie";

// POST /api/import — restore a family from a Tiedenwerk backup file (or a Kinboard one)
// (Milestone D Task 3; inverts GET /api/export).
//
// Deliberately reachable without a session, and the one route in the
// family-data set that is. Restoring a backup is the first thing a fresh
// install does: /join uploads the file, this route creates the new family,
// and only then can the browser join it and be issued a session. Requiring a
// session here would mean you can only restore a backup onto an install that
// already has a family — i.e. never, on the machine that actually needs it.
//
// What that grants a stranger is bounded, and it is the same thing
// /api/session/create already grants: make a *new* family from data they
// supplied themselves — and, like it, only while the server has no family
// yet, unless TIEDENWERK_ALLOW_NEW_FAMILIES=true (lib/family-gate.ts). It reads nothing, and it cannot touch a family that
// already exists — every row is rewritten to a freshly generated id, and the
// join code for the result is returned only to the caller who uploaded the
// file. The exposure is disk, so that is what the rate limit below bounds.
//
// FK-respecting import order (mirrors + extends the comment atop
// src/app/api/export/route.ts — extended here with the concrete
// column-level dependencies that determine table insertion order):
//   families → people → calendars → event_series → events; people → todos
//   birthdays → birthday_gift_ideas
//   notes
//   recipes → recipe_ingredients / recipe_tags → recipe_tag_assignments
//   meal_plans → meal_plan_entries
//   item_catalog → shopping_items (also needs people + recipes first)
//   families → vehicles / tickers (standalone, family-scoped)
//   people → pocket_money_accounts → pocket_money_goals →
//     pocket_money_transactions / pocket_money_withdrawal_requests
//   point_rewards; people → point_redemptions (pocket_money_accounts too,
//     optionally: account_id is nullable since RFC-017)
//   people → point_purchases (RFC-017 §5, the creature shop)
//   people → creatures (RFC-017; a backup from before it has none, and gets
//     them derived from its accounts by the migration's own rule)
//   todos → todo_occurrences / todo_events
//   rooms → catalogue_items; media_players, timers, context_rules, messages,
//     birthday_contact_tombstones, layouts, family_photos (+ their files)
//   settings (family_id only)
//
// A backup made before a table was exported has no key for it, and restores
// without it, as it always did.
//
// NEVER imported (matches export's NEVER-exported list): families.join_code
// (a fresh one is generated), devices, push_subscriptions,
// notification_preferences, scheduled_notifications, notification_logs,
// oauth_credentials, integration_secrets, settings_pin.

const MAX_BYTES = 25 * 1024 * 1024; // 25 MB
const CHUNK_SIZE = 500;
const JOIN_CODE_MAX_ATTEMPTS = 10;

// Per-table remap spec. Every column NOT listed here is copied through
// unchanged from the exported row (forward-compatible with new non-FK
// columns added later).
interface TableSpec {
  table: string;
  hasOwnId: boolean; // false only for recipe_tag_assignments (composite PK)
  hasFamilyId: boolean;
  requiredFks: string[]; // row is skipped (and counted) if unresolved
  nullableFks: string[]; // set to NULL if unresolved
  forceNullColumns: string[]; // external references, always nulled
  arrayFks: string[]; // uuid[] columns, remapped element-wise, unmapped elements dropped
  /**
   * JSON columns in which any id of a row in this backup is rewritten to its
   * new id (lib/backup/remap-json.ts): a layout's per-child widget, the
   * default layouts, a room named in a setting.
   */
  jsonFks: string[];
  /**
   * Settings keys whose *value* is a row id from another table.
   *
   * The remap works on columns, and `settings` has none that hold ids — the
   * id sits inside the JSON value. So `default_calendar_id` came through a
   * restore still naming a calendar from the source install, and the calendar
   * page's "default calendar" pointed at something that no longer existed.
   *
   * Only ids that reference another Tiedenwerk row belong here. Real settings
   * carry plenty of other UUIDs — a camera's own id, a Home Assistant
   * dashboard's id — that are internal to the setting's own blob and must be
   * left alone.
   */
  settingValueFks: string[];
  /**
   * Fixes up a column the database would refuse, where refusing it would be
   * out of all proportion: one bad cosmetic value must not fail and roll back
   * an entire restore. Runs on the copied row, after the id remapping.
   */
  normalize?: (row: Record<string, unknown>) => void;
}

function spec(table: string, overrides: Partial<TableSpec> = {}): TableSpec {
  return {
    table,
    hasOwnId: true,
    hasFamilyId: true,
    requiredFks: [],
    nullableFks: [],
    forceNullColumns: [],
    arrayFks: [],
    jsonFks: [],
    settingValueFks: [],
    ...overrides,
  };
}

// Insertion order — every table GET /api/export writes under `data` MUST
// appear here, and every column holding another row's id must be remapped:
// e2e/backup-coverage.spec.ts holds both lists to the schema.
const TABLE_SPECS: TableSpec[] = [
  spec("people"),
  spec("calendars", { nullableFks: ["person_id"] }),
  // A repeating event's rule; its occurrences below name it by (series_id,
  // calendar_id), both remapped, so they stay in the restored series.
  spec("event_series", { requiredFks: ["calendar_id"], nullableFks: ["person_id"] }),
  spec("events", {
    hasFamilyId: false, // scoped via calendar_id, no family_id column
    requiredFks: ["calendar_id"],
    // series_id is null when its series is not in the backup: one made
    // before event_series was exported (detachSeriesWithoutRow, below).
    nullableFks: ["person_id", "series_id"],
    forceNullColumns: ["google_event_id"], // foreign account, never valid post-import
    normalize: (row) => {
      if (row.series_id === null) {
        row.series_day = null;
        row.series_exception = false;
      }
    },
  }),
  spec("todos", {
    nullableFks: ["person_id", "last_completed_by"],
    forceNullColumns: ["source_device_id"], // devices are never exported
    // Whose turn it is goes round these people (migrations/066_todo_turns.sql).
    arrayFks: ["rotation_person_ids"],
  }),
  spec("todo_point_awards", {
    requiredFks: ["person_id"],
    nullableFks: ["todo_id"],
  }),
  // Whose turn each past day was, and whether it was done.
  spec("todo_occurrences", {
    requiredFks: ["todo_id"],
    nullableFks: ["person_id", "completed_by"],
  }),
  // The task log. Inserting the tasks above wrote a "created" entry for each,
  // dated now; those are replaced by the backup's own log (see the insert
  // loop), so a restore does not read as every task being created today.
  spec("todo_events", {
    nullableFks: ["todo_id", "person_id"],
    forceNullColumns: ["device_id"], // devices are never exported
    jsonFks: ["detail"],
  }),
  spec("subjects"),
  spec("schedules", { requiredFks: ["person_id"] }),
  spec("birthdays", { nullableFks: ["person_id"] }),
  spec("birthday_gift_ideas", { requiredFks: ["birthday_id"] }),
  spec("notes", { nullableFks: ["person_id"] }),
  spec("recipes"),
  spec("recipe_ingredients", { hasFamilyId: false, requiredFks: ["recipe_id"] }),
  spec("recipe_tags"),
  spec("recipe_tag_assignments", {
    hasOwnId: false,
    hasFamilyId: false,
    requiredFks: ["recipe_id", "tag_id"],
  }),
  spec("meal_plans"),
  spec("meal_plan_entries", {
    hasFamilyId: false,
    requiredFks: ["meal_plan_id"],
    nullableFks: ["recipe_id"],
    arrayFks: ["attendees"],
  }),
  spec("item_catalog"),
  spec("shopping_items", {
    nullableFks: ["catalog_item_id", "recipe_id", "added_by"],
    forceNullColumns: ["source_device_id"], // devices are never exported
  }),
  spec("vehicles"),
  spec("tickers"),
  spec("rooms"),
  spec("catalogue_items", { nullableFks: ["room_id"] }),
  spec("media_players", { jsonFks: ["config"] }),
  spec("timers"),
  // Keyed by (family_id, rule_id): no id of its own.
  spec("context_rules", { hasOwnId: false, jsonFks: ["config"] }),
  spec("messages", {
    // Devices are never exported, and a message's assistant request is
    // short-lived and not either; the sender's name stays in sender_label.
    forceNullColumns: ["sender_device_id", "acknowledged_by_device_id", "action_request_id"],
  }),
  // Keyed by (family_id, contact_source): no id of its own.
  spec("birthday_contact_tombstones", { hasOwnId: false }),
  // Which layout each screen shows is on the device (devices.layout_id), and
  // devices are never exported: a restored family's screens join again and
  // show the family's default layouts (`layout_defaults`, remapped below).
  spec("layouts", { jsonFks: ["home", "screensaver"] }),
  // The rows only; the files are linked in from this server's files folder
  // before the insert (lib/backup/photo-files.ts), and a photo whose file is
  // not here is left out.
  spec("family_photos"),
  spec("pocket_money_accounts", {
    requiredFks: ["person_id"],
    // The creature's old columns (species, style, look, stages, reward mode)
    // are on every account of a backup made before RFC-017 §7 step 5. They
    // are not written back: the creature is restored from `creatures`, or
    // derived from these very columns for a backup older than RFC-017
    // (creaturesForOldBackup, before anything is written).
    normalize: dropOldAccountCreatureColumns,
  }),
  spec("pocket_money_goals", { hasFamilyId: false, requiredFks: ["account_id"] }),
  spec("pocket_money_transactions", {
    hasFamilyId: false,
    requiredFks: ["account_id"],
    nullableFks: ["related_goal_id", "created_by_person_id"],
  }),
  spec("pocket_money_withdrawal_requests", {
    hasFamilyId: false,
    requiredFks: ["account_id"],
    nullableFks: ["parent_decided_by_person_id", "related_goal_id"],
  }),
  // What a full-state sync owns (migration 107): keyed by the rows they
  // pair, so a restore keeps the pairing and the next push books nothing twice.
  spec("ledger_sync_mirror", { hasOwnId: false, requiredFks: ["account_id", "transaction_id"] }),
  spec("shopping_sync_items", { hasOwnId: false, requiredFks: ["shopping_item_id"] }),
  spec("point_rewards"),
  // Devices are never carried over, so who asked and who decided is lost;
  // the request, its cost and its status are what the balance needs.
  spec("point_redemptions", {
    // Per child since RFC-017. A backup from before has only account_id; the
    // person is filled in from the backup's own accounts before this runs
    // (personForOldRedemptions). The account is not written back: nothing
    // reads it, the database fills it from the child while the column lasts
    // (point_redemptions_fill_keys), and RFC-017 §7 step 5 drops it.
    requiredFks: ["person_id"],
    nullableFks: ["reward_id"],
    forceNullColumns: ["requested_by_device_id", "decided_by_device_id"],
    normalize: dropOldRedemptionAccount,
  }),
  // The creature shop (RFC-017 §5): the person is remapped like the requests'.
  // A backup from before the shop has none, and nothing was bought.
  spec("point_purchases", { requiredFks: ["person_id"] }),
  // Keyed by the child: no id of its own, so person_id is remapped as an FK.
  // A backup from before RFC-017 has none of its own; creaturesForOldBackup
  // has derived them from its accounts by then.
  spec("creatures", {
    hasOwnId: false,
    requiredFks: ["person_id"],
    // A style this release does not know -- a backup from a newer one, or a
    // hand-edited file -- restores as classic instead of tripping the CHECK;
    // a look the editor would refuse (an unknown key, a colour outside the
    // sets) as {}, the creature's own. A cosmetic field never fails a restore.
    normalize: (row) => {
      row.style = restorableAvatarStyle(row.style);
      row.look = restorableLook(row.look);
    },
  }),
  spec("settings", {
    settingValueFks: [SETTINGS_KEYS.defaultCalendarId],
    // layout_defaults names layouts, a Home Assistant setting a room: ids of
    // rows in the backup, rewritten wherever they appear in the value.
    jsonFks: ["value"],
  }),
];

interface ExportPayload {
  format: string;
  version: number;
  family: { id: string; name: string };
  data: Record<string, unknown[]>;
  /**
   * Added in export version 2. Absent from version 1 backups, which is
   * why every read of it is guarded rather than assumed.
   */
  storage?: {
    included: boolean;
    object_count: number;
    objects: Array<{ table: string; row_id: string; bucket: string; path: string; column?: string }>;
    note: string;
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Occurrences whose series is not in the backup, let go of it: returns how
 * many. A backup made before event_series was exported carries series_id on
 * every occurrence of a repeating event and no series at all; restoring the
 * id would fail the whole restore on events_series_fkey. The occurrences come
 * back as single events, and the warning says so.
 */
function detachSeriesWithoutRow(data: Record<string, unknown[]>): number {
  const series = new Set(
    (Array.isArray(data.event_series) ? data.event_series : [])
      .filter(isRecord)
      .map((row) => row.id),
  );
  let detached = 0;
  for (const row of Array.isArray(data.events) ? data.events : []) {
    if (!isRecord(row) || row.series_id == null || series.has(row.series_id)) continue;
    row.series_id = null;
    detached++;
  }
  return detached;
}

// Validates request shape. Returns either the parsed payload or an
// { error, status } describing why it was rejected (Step 1).
function validatePayload(body: unknown): { payload: ExportPayload } | { error: string; status: number } {
  if (!isRecord(body)) {
    return { error: "Invalid backup file", status: 400 };
  }
  // Version 2 only adds the `storage` block; the data section is identical,
  // so both restore the same way. Accepting a range rather than one number
  // also means a future additive bump doesn't lock users out of their own
  // backups until they upgrade.
  const SUPPORTED_VERSIONS = [1, 2];
  // "tiedenwerk-export" since the rename; a file saved before it says
  // "kinboard-export" and restores the same way.
  const SUPPORTED_FORMATS = ["tiedenwerk-export", "kinboard-export"];
  if (
    typeof body.format !== "string" ||
    !SUPPORTED_FORMATS.includes(body.format) ||
    typeof body.version !== "number" ||
    !SUPPORTED_VERSIONS.includes(body.version)
  ) {
    return {
      error: `Not a Tiedenwerk export (expected format="tiedenwerk-export", version ${SUPPORTED_VERSIONS.join(" or ")})`,
      status: 400,
    };
  }
  const family = body.family;
  if (!isRecord(family) || typeof family.id !== "string" || typeof family.name !== "string") {
    return { error: "Backup file is missing family metadata", status: 400 };
  }
  const data = body.data;
  if (!isRecord(data)) {
    return { error: "Backup file is missing a data object", status: 400 };
  }
  // Structural check: any known table key present must be an array.
  // Unknown keys are ignored (forward compat with future export additions).
  for (const { table } of TABLE_SPECS) {
    const value = data[table];
    if (value !== undefined && !Array.isArray(value)) {
      return { error: `data.${table} must be an array`, status: 400 };
    }
  }
  return {
    payload: {
      format: body.format as string,
      version: body.version as number,
      // Trim: backups from families created before name-trimming shipped can
      // carry trailing whitespace, which would re-arm the delete-confirmation
      // trap the trim fix closed.
      family: { id: family.id, name: family.name.trim() },
      data: data as Record<string, unknown[]>,
      // Which uploaded files the backup refers to (and, in an archive,
      // carries). Read as untrusted like everything else: every use checks it.
      storage: isRecord(body.storage) ? (body.storage as ExportPayload["storage"]) : undefined,
    },
  };
}

/**
 * A table of the backup that would not go in. The restore page shows `error`
 * and `table` (#458) and, since the database's or the file store's own words
 * stay in the server log, the correlation id that finds them there.
 */
async function tableFailed(table: string, err: unknown): Promise<NextResponse> {
  const id = await logApiError(`import ${table}`, err);
  return NextResponse.json(
    { error: "could not restore this part of the backup", code: "internal_error", correlationId: id, table },
    { status: 500, headers: { [CORRELATION_HEADER]: id } },
  );
}

export async function POST(request: NextRequest) {
  // The files of a backup archive, when /api/import/archive is the caller
  // (in process, with the archive's JSON document as the body). It has
  // metered and checked the request already.
  const archive = archiveFilesFor(request);

  // A 25 MB write that anyone can issue, so meter it the way
  // /api/session/create meters family creation. Restoring a backup is
  // something a person does once, twice if the first attempt failed — nobody
  // legitimately does it in a loop.
  const ip = clientIp(request);
  const limit = archive ? { limited: false, retryAfterMs: 0 } : hitAnonymousLimit(`import:ip:${ip}`, 3, 60_000);
  const globalLimit = archive ? { limited: false, retryAfterMs: 0 } : hitLimit("global:import", 12, 60_000);
  if (limit.limited || globalLimit.limited) {
    return NextResponse.json(
      { error: "too many attempts, slow down" },
      { status: 429, headers: { "Retry-After": String(Math.ceil(Math.max(limit.retryAfterMs, globalLimit.retryAfterMs) / 1000)) } },
    );
  }

  // A restore always makes a NEW family (every row gets a fresh id, see
  // above), so it falls under the same rule as /api/session/create: once the
  // server has a family, only by the operator's opt-in (lib/family-gate.ts).
  // Checked before the body is read, so a refused upload costs nothing.
  const familiesAtStart = await countFamilies(createAdminClient());
  const refusal = newFamilyRefusal(familiesAtStart);
  if (refusal) return NextResponse.json(refusal.body, { status: refusal.status });

  const contentLength = request.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_BYTES) {
    return NextResponse.json({ error: "Backup file exceeds 25 MB" }, { status: 400 });
  }

  let rawBody: unknown;
  try {
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > MAX_BYTES) {
      return NextResponse.json({ error: "Backup file exceeds 25 MB" }, { status: 400 });
    }
    rawBody = JSON.parse(text);
  } catch {
    return NextResponse.json({ error: "Backup file is not valid JSON" }, { status: 400 });
  }

  const validated = validatePayload(rawBody);
  if ("error" in validated) {
    return NextResponse.json({ error: validated.error }, { status: validated.status });
  }
  const { payload } = validated;
  // RFC-014 §4.2: a backup from before holiday_region existed carries only
  // holiday_country (or nothing, meaning Germany). Give the restored family
  // the region it effectively had, as the migration does for live ones.
  // Added before the id map below, so the row is remapped like any other.
  payload.data.settings = withHolidayRegion(payload.data.settings ?? [], () => crypto.randomUUID());
  personForOldRedemptions(payload.data);
  creaturesForOldBackup(payload.data);
  const detachedOccurrences = detachSeriesWithoutRow(payload.data);

  const supabase = createAdminClient();
  const db = supabase as any;

  // ---- Step 2: build the old-id → new-id map -----------------------
  const newFamilyId = crypto.randomUUID();
  const idMap = new Map<string, string>();
  idMap.set(payload.family.id, newFamilyId);

  for (const { table, hasOwnId } of TABLE_SPECS) {
    if (!hasOwnId) continue;
    const rows = payload.data[table];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (isRecord(row) && typeof row.id === "string") {
        idMap.set(row.id, crypto.randomUUID());
      }
    }
  }

  // Settings: settings_pin is a pure secret (no public part) and never
  // legitimately exported — dropped defensively. Every other SECRET_FIELDS
  // key re-runs splitSecrets to strip only the secret sub-path(s); the
  // surrounding public value (e.g. HA base_url + entity/dashboard
  // selections, Immich/Unsplash URLs, Google calendar selections, Bring
  // list selections) is legitimate user config that must survive a
  // restore. splitSecrets is also defense-in-depth here: it strips any raw
  // secret or sentinel a hand-edited backup file could carry, even though
  // export already scrubbed secrets at write time.
  const secretKeys = new Set(Object.keys(SECRET_FIELDS));
  let scrubbedSettingsCount = 0;
  const settingsRows: Record<string, unknown>[] = [];
  for (const row of payload.data.settings ?? []) {
    if (!isRecord(row) || typeof row.key !== "string") continue;
    if (row.key === SETTINGS_KEYS.settingsPin) continue;
    // RFC-014 §5: the family's sync choice comes back, its status does not --
    // the restored family has none of the backup's synced rows' history and
    // is due at once. A value that is not a sync setting is dropped.
    if (row.key === SETTINGS_KEYS.schoolHolidaySync) {
      const restored = restoredSyncSetting(row.value);
      if (restored) settingsRows.push({ ...row, value: restored });
      continue;
    }
    if (secretKeys.has(row.key)) {
      const { publicValue, secretValue } = splitSecrets(row.key, row.value);
      if (secretValue && Object.keys(secretValue).length > 0) {
        scrubbedSettingsCount++;
      }
      settingsRows.push({ ...row, value: publicValue });
      continue;
    }
    settingsRows.push(row);
  }
  const droppedSettingsCount = (payload.data.settings ?? []).length - settingsRows.length;
  payload.data.settings = settingsRows;

  // ---- Create the new family row FIRST — every child table's family_id
  // (or transitive parent) FK requires it to exist before any child insert.
  // Join code: same generation pattern as /api/session/create and
  // useRegenerateJoinCode (src/hooks/use-supabase-queries.ts) — 6-char
  // A-Z0-9 alphabet, retry on Postgres unique-violation (23505).
  let joinCode = generateJoinCode();
  let attempts = 0;
  for (;;) {
    const { error } = await db.from("families").insert({
      id: newFamilyId,
      name: payload.family.name,
      join_code: joinCode,
    });
    if (!error) break;
    if (error.code === "23505" && attempts < JOIN_CODE_MAX_ATTEMPTS) {
      joinCode = generateJoinCode();
      attempts++;
      continue;
    }
    return tableFailed("families", error);
  }

  // ---- Step 2 (cont'd) + Step 3: transform + insert per table -------
  const skipCounts = new Map<string, number>(); // "table:reason" -> count

  // idMap is built from EVERY row's id up front (pass 1), before we know
  // whether a given row will later be skipped for an unresolved required
  // FK. Without tracking that separately, a row referencing a skipped
  // row's id (e.g. a pocket_money_goal pointing at a pocket_money_account
  // that got skipped for an unresolved person_id) would "resolve" to a
  // UUID that was never actually inserted — a dangling FK that fails the
  // insert instead of cascading as a clean, counted skip. skippedOldIds
  // tracks old ids of rows we decided NOT to insert so resolve() can
  // treat references to them the same as references to ids that were
  // never in the export at all.
  const skippedOldIds = new Set<string>();

  function resolve(oldValue: unknown): string | undefined {
    if (typeof oldValue !== "string") return undefined;
    if (skippedOldIds.has(oldValue)) return undefined;
    return idMap.get(oldValue);
  }

  function transformRow(
    row: Record<string, unknown>,
    tableSpec: TableSpec
  ): Record<string, unknown> | null {
    const out: Record<string, unknown> = { ...row };
    const oldId = typeof row.id === "string" ? row.id : undefined;

    if (tableSpec.hasOwnId) {
      const newId = oldId ? idMap.get(oldId) : undefined;
      if (!newId) {
        if (oldId) skippedOldIds.add(oldId);
        return null; // every id was pre-registered above; defensive only
      }
      out.id = newId;
    }

    if (tableSpec.hasFamilyId) {
      out.family_id = newFamilyId;
    }

    for (const column of tableSpec.requiredFks) {
      const mapped = resolve(row[column]);
      if (!mapped) {
        const key = `${tableSpec.table}:${column}`;
        skipCounts.set(key, (skipCounts.get(key) ?? 0) + 1);
        if (oldId) skippedOldIds.add(oldId);
        return null;
      }
      out[column] = mapped;
    }

    for (const column of tableSpec.nullableFks) {
      out[column] = resolve(row[column]) ?? null;
    }

    for (const column of tableSpec.forceNullColumns) {
      out[column] = null;
    }

    if (tableSpec.settingValueFks.length > 0 && typeof row.key === "string") {
      if (tableSpec.settingValueFks.includes(row.key)) {
        const mapped = resolve(row.value);
        if (!mapped) {
          // The calendar it named didn't come across. Dropping the setting
          // leaves the app to fall back to its own default, which is a good
          // deal better than a pointer to a row in someone else's install.
          const key = `${tableSpec.table}:${row.key}`;
          skipCounts.set(key, (skipCounts.get(key) ?? 0) + 1);
          return null;
        }
        out.value = mapped;
      }
    }

    for (const column of tableSpec.jsonFks) {
      if (column in out) out[column] = remapIdsInJson(out[column], resolve);
    }

    for (const column of tableSpec.arrayFks) {
      const oldValue = row[column];
      out[column] = Array.isArray(oldValue)
        ? oldValue
            .filter((v): v is string => typeof v === "string")
            .map((v) => resolve(v))
            .filter((v): v is string => v !== undefined)
        : null;
    }

    tableSpec.normalize?.(out);
    return out;
  }

  // ---- Uploaded files ----------------------------------------------
  // From the archive when the backup is one (/api/import/archive staged and
  // checked them; lib/backup/archive-context.ts), always under the restored
  // family's own keys and never over an existing file. For a plain JSON
  // backup, or a file the archive lacks, the photo library falls back to
  // this server's disk, under the backup's family (lib/backup/photo-files.ts).
  // Which files a caller may have linked out of the files folder: lib/backup/
  // photo-files.ts diskFileAccess, which fails closed. The archive's own
  // files need no such rule: they are the caller's own bytes.
  const placedKeys: Array<{ bucket: Bucket; key: string }> = [];
  let photosMissing = 0;
  let photosRefused = 0;
  let photosRefusedReason = "unchecked" as Exclude<DiskFileAccess, true>;
  let filesFromArchive = 0;
  let diskAccess: DiskFileAccess | undefined;

  async function photoFilesAllowed(): Promise<DiskFileAccess> {
    if (diskAccess !== undefined) return diskAccess;
    const { data: existing, error } = await db.from("families").select("id").eq("id", payload.family.id).maybeSingle();
    const session = !error && existing ? await verifySession(sessionTokenFrom(request.cookies)) : null;
    return (diskAccess = diskFileAccess({
      lookupFailed: !!error,
      familyExists: !!existing,
      familiesAtStart,
      sessionFamily: session?.familyId,
      backupFamily: payload.family.id,
    }));
  }

  /** One file of the photo library under its restored key: "placed", or why not. */
  async function carryPhoto(oldKey: unknown, newKey: string, root: string | null): Promise<"placed" | "missing" | "refused"> {
    const staged = typeof oldKey === "string" ? archive?.get(PHOTO_BUCKET, oldKey) : undefined;
    if (staged) {
      if ((await placeObject(PHOTO_BUCKET, newKey, staged)) !== "placed") return "missing";
      placedKeys.push({ bucket: PHOTO_BUCKET, key: newKey });
      filesFromArchive++;
      return "placed";
    }
    if (!root || typeof oldKey !== "string") return "missing";
    const access = await photoFilesAllowed();
    if (access !== true) {
      photosRefusedReason = access;
      return "refused";
    }
    if (!(await linkPhotoFile(oldKey, newKey, root))) return "missing";
    placedKeys.push({ bucket: PHOTO_BUCKET, key: newKey });
    return "placed";
  }

  async function carryPhotoFiles(
    rows: Record<string, unknown>[],
  ): Promise<{ rows: Record<string, unknown>[] } | { error: string }> {
    const root = filesRoot();
    const kept: Record<string, unknown>[] = [];
    try {
      for (const row of rows) {
        const key = restoredPhotoKey(row.storage_path, payload.family.id, newFamilyId);
        const photo = key ? await carryPhoto(row.storage_path, key, root) : "missing";
        if (photo !== "placed") {
          if (photo === "refused") photosRefused++;
          else photosMissing++;
          continue;
        }
        // A missing thumbnail is a degraded photo, not a lost one: the
        // screens fall back to the original, as after a failed upload.
        const thumb = restoredPhotoKey(row.thumbnail_path, payload.family.id, newFamilyId);
        if (thumb && (await carryPhoto(row.thumbnail_path, thumb, root)) === "placed") {
          kept.push({ ...row, storage_path: key, thumbnail_path: thumb });
        } else {
          kept.push({ ...row, storage_path: key, thumbnail_path: null });
        }
      }
    } catch (err) {
      return { error: err instanceof Error ? err.message : `${PHOTO_BUCKET}: could not store a file` };
    }
    return { rows: kept };
  }

  // The other uploaded pictures (recipes, vehicles, goals, the catalogue,
  // birthdays) are rows with an image URL. From an archive, each file goes
  // under the restored family's key and its row's URL with it. Only a file
  // under the backup's own family's key is placed: one under any other key
  // (another family's, or none) is left out and counted, so a hand-made
  // archive cannot write into another family's files. Without the file, the
  // URL is kept as it was, as before.
  const storageObjects = isRecord(payload.storage) && Array.isArray(payload.storage.objects)
    ? payload.storage.objects.filter(isRecord)
    : [];
  let picturesNotCarried = 0;
  let picturesRefused = 0;

  async function carryPictures(): Promise<string | null> {
    const rowsById = new Map<string, Record<string, unknown>>();
    for (const [table, rows] of Object.entries(payload.data)) {
      if (!Array.isArray(rows)) continue;
      for (const row of rows) if (isRecord(row) && typeof row.id === "string") rowsById.set(`${table}:${row.id}`, row);
    }
    try {
      for (const object of storageObjects) {
        const { table, row_id: rowId, bucket, path: oldKey } = object;
        if (bucket === PHOTO_BUCKET || typeof bucket !== "string" || typeof oldKey !== "string" || !isBucket(bucket)) continue;
        const staged = archive?.get(bucket, oldKey);
        if (!staged) {
          picturesNotCarried++;
          continue;
        }
        const newKey = restoredPhotoKey(oldKey, payload.family.id, newFamilyId);
        if (!newKey) {
          picturesRefused++;
          continue;
        }
        const placed = await placeObject(bucket, newKey, staged);
        if (placed === "placed") placedKeys.push({ bucket, key: newKey });
        filesFromArchive++;
        const row = rowsById.get(`${table}:${rowId}`);
        const column = typeof object.column === "string" ? object.column : "image_url";
        if (row && typeof row[column] === "string") {
          row[column] = (row[column] as string).replace(
            /(\/storage\/v1\/object\/public\/)[^/]+\/.+$/,
            (_m, prefix: string) => `${prefix}${bucket}/${encodeURI(newKey)}`,
          );
        }
      }
    } catch (err) {
      return err instanceof Error ? err.message : "could not store a file";
    }
    return null;
  }

  async function rollback(): Promise<void> {
    // Files first: they are only reachable through the rows about to go.
    for (const { bucket, key } of placedKeys) await removeObjects(bucket, [key]).catch(() => {});
    // Every imported table cascades (directly or transitively) from
    // `families.id ON DELETE CASCADE` — verified against init.sql +
    // migrations/046_vehicles.sql / migrations/041_tickers.sql / migrations/031_pocket_money.sql.
    // Deleting the new family row is therefore sufficient to wipe
    // everything inserted so far; no child table needs an explicit delete.
    // It goes through delete_family, which sets kinboard.hard_delete: a plain
    // delete has the recycle bin's triggers bin the cascaded rows instead of
    // deleting them, leaving them behind with no family (#344).
    await db.rpc("delete_family", { p_family_id: newFamilyId });
  }

  const picturesError = await carryPictures();
  if (picturesError) {
    await rollback();
    return tableFailed("storage", picturesError);
  }

  for (const tableSpec of TABLE_SPECS) {
    const sourceRows = payload.data[tableSpec.table];
    if (tableSpec.table === "todo_events" && Array.isArray(sourceRows)) {
      // The family is new: every entry in its log so far is a "created" the
      // task inserts above just wrote. The backup's own log replaces them. A
      // backup from before the log was exported keeps them, as it always did.
      const { error } = await db.from("todo_events").delete().eq("family_id", newFamilyId);
      if (error) {
        await rollback();
        return tableFailed("todo_events", error);
      }
    }
    if (!Array.isArray(sourceRows) || sourceRows.length === 0) continue;

    const rowsToInsert: Record<string, unknown>[] = [];
    for (const row of sourceRows) {
      if (!isRecord(row)) continue;
      const transformed = transformRow(row, tableSpec);
      if (transformed) rowsToInsert.push(transformed);
    }
    if (tableSpec.table === "family_photos") {
      const carried = await carryPhotoFiles(rowsToInsert);
      if ("error" in carried) {
        await rollback();
        return tableFailed("family_photos", carried.error);
      }
      rowsToInsert.splice(0, rowsToInsert.length, ...carried.rows);
    }
    if (rowsToInsert.length === 0) continue;

    for (let i = 0; i < rowsToInsert.length; i += CHUNK_SIZE) {
      const chunk = rowsToInsert.slice(i, i + CHUNK_SIZE);
      const { error } = await db.from(tableSpec.table).insert(chunk);
      if (error) {
        await rollback();
        return tableFailed(tableSpec.table, error);
      }
    }
  }

  const warnings: string[] = [];
  for (const [key, count] of skipCounts) {
    const [table, column] = key.split(":");
    warnings.push(`${table}: skipped ${count} row(s) — unresolved ${column}`);
  }
  if (detachedOccurrences > 0) {
    warnings.push(
      `events: ${detachedOccurrences} occurrence(s) of repeating events restored as single events — this backup has no repeat rules (made before they were included); set the repeat again to keep them going`
    );
  }
  if (droppedSettingsCount > 0) {
    warnings.push(
      `settings: dropped ${droppedSettingsCount} row(s) with no public value to restore (PIN) — reconnect after import`
    );
  }
  if (scrubbedSettingsCount > 0) {
    warnings.push(
      `settings: stripped secret fields from ${scrubbedSettingsCount} row(s) — reconnect those integrations after import`
    );
  }
  // A plain JSON backup carries the pictures' URLs and not the files. Say
  // so: otherwise the restore reports success and the user finds broken
  // images later, with nothing connecting the two. The photo library is
  // counted on its own, below. A version 2 backup without an object list
  // (none was ever written) is taken at its count.
  const storageObjectCount = storageObjects.length > 0 || !isRecord(payload.storage)
    ? picturesNotCarried
    : typeof payload.storage.object_count === "number"
      ? payload.storage.object_count
      : 0;
  if (storageObjectCount > 0) {
    warnings.push(
      `storage: ${storageObjectCount} uploaded image(s) are referenced but not contained in this backup — copy the storage volume too, or they will be missing`
    );
  }

  if (photosMissing > 0) {
    warnings.push(
      `photos: skipped ${photosMissing} photo(s) — their files are not on this server: a family's photos are deleted with the family, and a .json backup does not contain them. Restore the .zip backup, which does, or, after moving servers, copy the old server's files folder here and restore again`
    );
  }
  if (picturesRefused > 0) {
    warnings.push(
      `storage: left out ${picturesRefused} picture(s) of the archive — their files are not under this backup's family`
    );
  }
  if (photosRefused > 0) {
    warnings.push(
      photosRefusedReason === "not_signed_in"
        ? `photos: skipped ${photosRefused} photo(s) — their family is on this server, and only a restore made signed in to it may copy its photos`
        : photosRefusedReason === "unknown_family"
          ? `photos: skipped ${photosRefused} photo(s) — their family is not on this server, and its files are taken from the files folder only when the restore is a new server's first family`
          : `photos: skipped ${photosRefused} photo(s) — could not check whose files they are`
    );
  }

  return NextResponse.json({
    family_id: newFamilyId,
    join_code: joinCode,
    name: payload.family.name,
    warnings,
    // How many uploaded files came out of the archive (0 for a JSON backup).
    files_restored: filesFromArchive,
  });
}
