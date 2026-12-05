import { createAdminClient } from "@/lib/db/server";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { API_KEY_FIELDS } from "@/lib/api-key-status";
import { asJson } from "@/lib/db/json";
import type { Json } from "@/types/database";

// Placeholder returned to the browser instead of a stored secret. Truthy,
// so existing `!!settings?.access_token`-style connected-checks keep
// working. A PUT that sends this value back means "keep the stored secret".
export const SECRET_SENTINEL = "__secret_stored__";

// Setting key → dotted paths (within the setting's JSON value) that must
// never reach the browser. Secrets rows store the SAME nested shape.
export const SECRET_FIELDS: Record<string, string[]> = {
  [SETTINGS_KEYS.homeAssistant]: ["access_token"],
  [SETTINGS_KEYS.immich]: ["api_key"],
  [SETTINGS_KEYS.unsplash]: ["access_key"],
  [SETTINGS_KEYS.googleCalendar]: ["access_token", "refresh_token"],
  [SETTINGS_KEYS.bringSettings]: ["credentials.accessToken", "credentials.refreshToken"],
  // Not a settings-table key — the outbound ICS feed token lives only in
  // integration_secrets (`upsertSecrets`/`getStoredSecrets` with key
  // "calendar_feed"). Added here purely so upsertSecrets' `SECRET_FIELDS[key] ?? []`
  // path filter doesn't drop the token; the settings table never holds a
  // calendar_feed row, so the sentinel/applySentinels path is inert for it.
  calendar_feed: ["token"],
  // Same shape as calendar_feed: settings_pin lives only in
  // integration_secrets (see src/app/api/pin/route.ts), never in `settings`.
  // Listed here so /api/settings would mask it defensively if a raw
  // settings_pin row ever reappeared (e.g. stale seed SQL).
  [SETTINGS_KEYS.settingsPin]: ["pin"],
  // Camera credentials. These lived in the `settings` row in the clear:
  // returned by /api/settings to every device, readable through PostgREST
  // by anything on the LAN (SELECT on `settings` is granted to anon), and
  // written verbatim into every backup — and /api/export has no PIN, so
  // the settings PIN did not protect them either. migrations/006_caldav.sql
  // names this exact hazard: "a password column here would be a password
  // handed to every device in the family".
  //
  // The wildcard is why expandPaths exists — cameras are a list, and each
  // entry carries its own credentials.
  [SETTINGS_KEYS.cameras]: [
    "cameras.*.auth.password",
    "cameras.*.webrtc_config.turn_password",
  ],
  // The install keys a family may set in Settings (RFC-023 §4.4,
  // lib/api-keys.ts). Like calendar_feed they live only here, never in
  // `settings`; listed so upsertSecrets keeps their fields, and so
  // /api/settings refuses them (DEDICATED_ROUTE_KEYS there).
  ...Object.fromEntries(Object.entries(API_KEY_FIELDS).map(([name, fields]) => [name, [...fields]])),
};

/**
 * Lists whose secrets are stored by the id of each entry, not its position.
 *
 * Camera passwords used to be stored by list position: `cameras.0.auth.password`
 * in the settings row's shape. Remove the first of two cameras and the second
 * moved to position 0 — and was handed the first camera's password, which it
 * then sent to its own host; reordering swapped them. So the secrets row
 * keeps these lists as an object keyed by the entry's id
 * (`{ cameras: { "<id>": { auth: { password } } } }`), every write replaces
 * that object whole (an entry for a camera that is gone is gone with it),
 * and a merge only fills a field into an `auth` or `webrtc_config` the
 * camera still has.
 *
 * A secrets row written before this keeps the list shape. It is read by
 * position against the settings row it was written with, as it always was,
 * and stored by id on the next save. Except when it is longer than the list:
 * that only happens after a camera was removed, and then which password
 * belonged to which camera can no longer be told — those passwords are not
 * used, and the cameras ask for theirs again in Settings → Cameras.
 */
export const KEYED_SECRET_LISTS: Record<string, { list: string; id: string }> = {
  [SETTINGS_KEYS.cameras]: { list: "cameras", id: "id" },
};

type JsonObject = Record<string, unknown>;

/** An id usable as a key in the secrets row: no path separator, nothing an object inherits. */
function usableId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    /^[A-Za-z0-9_:-]{1,128}$/.test(id) &&
    id !== "__proto__" && id !== "constructor" && id !== "prototype"
  );
}

/** The ids of a keyed list's entries by position, null where an id is missing, unusable or shared. */
function listIds(key: string, value: unknown): Array<string | null> {
  const keyed = KEYED_SECRET_LISTS[key];
  if (!keyed) return [];
  const list = isObject(value) ? value[keyed.list] : undefined;
  if (!Array.isArray(list)) return [];
  const ids = list.map((entry) => (isObject(entry) && usableId(entry[keyed.id]) ? (entry[keyed.id] as string) : null));
  const seen = new Map<string, number>();
  for (const id of ids) if (id) seen.set(id, (seen.get(id) ?? 0) + 1);
  return ids.map((id) => (id && seen.get(id) === 1 ? id : null));
}

/**
 * For a keyed list, a concrete path in the settings shape
 * (`cameras.2.auth.password`) as it is stored in the secrets row
 * (`cameras.<id>.auth.password`), or null when the entry has no usable id.
 * Any other path is returned unchanged.
 */
function storedPath(key: string, value: unknown, path: string): string | null {
  const keyed = KEYED_SECRET_LISTS[key];
  if (!keyed) return path;
  const parts = path.split(".");
  if (parts[0] !== keyed.list || !/^\d+$/.test(parts[1] ?? "")) return path;
  const id = listIds(key, value)[Number(parts[1])];
  return id ? [keyed.list, id, ...parts.slice(2)].join(".") : null;
}

const warnedUnmatched = new Set<string>();

/**
 * A secrets row in the stored-by-id shape, read against `value`, the
 * settings row it belongs to. A row still in the old list shape is mapped
 * by position (see KEYED_SECRET_LISTS for when it cannot be).
 */
export function keyedSecrets(key: string, value: unknown, secrets: unknown): unknown {
  const keyed = KEYED_SECRET_LISTS[key];
  if (!keyed || !isObject(secrets)) return secrets;
  const stored = secrets[keyed.list];
  const byId: JsonObject = {};
  if (Array.isArray(stored)) {
    const ids = listIds(key, value);
    if (stored.length > ids.length) {
      // A camera was removed while passwords were kept by position: which of
      // these is whose cannot be told, so none is used.
      const note = `${key}:${stored.length}:${ids.join(",")}`;
      if (!warnedUnmatched.has(note) && stored.some((entry) => entry !== null && entry !== undefined)) {
        // Once per list, not on every camera snapshot.
        warnedUnmatched.add(note);
        console.warn(
          `[secrets] ${key}: stored passwords no longer line up with the list (${stored.length} for ${ids.length}); ` +
            "they are not used, and need entering again in Settings",
        );
      }
    } else {
      stored.forEach((entry, i) => {
        const id = ids[i];
        if (id && isObject(entry)) byId[id] = entry;
      });
    }
  } else if (isObject(stored)) {
    for (const [id, entry] of Object.entries(stored)) if (usableId(id) && isObject(entry)) byId[id] = entry;
  }
  return { ...secrets, [keyed.list]: byId };
}

function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Objects and arrays both index by key; arrays just use numeric ones. */
function isContainer(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null;
}

/**
 * Expand a path containing `*` into one concrete path per array element.
 *
 * Cameras are a list and each entry carries its own credentials, so no
 * fixed path names them: `cameras.*.auth.password` becomes
 * `cameras.0.auth.password`, `cameras.1.auth.password`, and so on against
 * the value being processed.
 *
 * A path with no `*` comes back unchanged, so every existing key behaves
 * exactly as it did.
 */
function expandPaths(value: unknown, path: string): string[] {
  if (!path.includes("*")) return [path];

  const parts = path.split(".");
  const i = parts.indexOf("*");
  const prefix = parts.slice(0, i).join(".");
  const suffix = parts.slice(i + 1).join(".");
  const arr = prefix ? getPath(value, prefix) : value;
  if (!Array.isArray(arr)) return [];

  return arr.flatMap((_, index) =>
    // Recurse so a second wildcard further along still expands.
    expandPaths(value, [prefix, String(index), suffix].filter(Boolean).join(".")),
  );
}

function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (!isContainer(cur)) return undefined;
    cur = (cur as JsonObject)[part];
  }
  return cur;
}

// Immutable set: returns a copy of obj with path set to value,
// creating intermediate objects as needed.
function setPath(obj: unknown, path: string, value: unknown): JsonObject {
  const parts = path.split(".");
  // Arrays must be cloned as arrays: rebuilding one as an object would
  // turn `cameras` into {0:…,1:…} and break every consumer while still
  // looking plausible in JSON.
  //
  // Cloning alone isn't enough, though. The secret half is built from nothing
  // (`secretValue ?? {}`), so there is no array here to clone — the level just
  // doesn't exist yet, and an empty object was the fallback. That produced the
  // exact {0:…,1:…} shape this comment warns about, on the one side nobody
  // looks at. When creating a level, shape it from the key about to be written
  // into it: a numeric segment means a list.
  const cloneFor = (v: unknown, nextKey: string | undefined): JsonObject =>
    Array.isArray(v)
      ? ([...v] as unknown as JsonObject)
      : isObject(v)
        ? { ...v }
        : nextKey !== undefined && /^\d+$/.test(nextKey)
          ? ([] as unknown as JsonObject)
          : {};

  const root: JsonObject = cloneFor(obj, parts[0]);
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    cur[parts[i]] = cloneFor(cur[parts[i]], parts[i + 1]);
    cur = cur[parts[i]] as JsonObject;
  }
  cur[parts[parts.length - 1]] = value;
  return root;
}

// Immutable delete of a dotted path (no-op if absent).
function deletePath(obj: unknown, path: string): unknown {
  if (!isContainer(obj)) return obj;
  const parts = path.split(".");
  const clone = (v: unknown): JsonObject =>
    Array.isArray(v) ? ([...v] as unknown as JsonObject) : { ...(v as JsonObject) };

  const root: JsonObject = clone(obj);
  let cur: JsonObject = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const next = cur[parts[i]];
    if (!isContainer(next)) return root;
    cur[parts[i]] = clone(next);
    cur = cur[parts[i]] as JsonObject;
  }
  delete cur[parts[parts.length - 1]];
  return root;
}

/**
 * Split a client-supplied setting value into the public part (stored in
 * `settings`) and the secret part (stored in `integration_secrets`).
 * Sentinel values are dropped from BOTH (public part must not contain the
 * path at all; secret part omitting it means "keep what's stored").
 *
 * The public part is typed `Json` because it goes into `settings.value`: the
 * value given is JSON (a request body or a stored setting), and taking
 * fields out of it keeps it JSON.
 */
export function splitSecrets(
  key: string,
  value: unknown
): { publicValue: Json; secretValue: JsonObject | null } {
  const paths = SECRET_FIELDS[key];
  if (!paths) return { publicValue: value as Json, secretValue: null };

  const keyed = KEYED_SECRET_LISTS[key];
  let publicValue = value;
  let secretValue: JsonObject | null = null;
  for (const path of paths.flatMap((p) => expandPaths(value, p))) {
    const v = getPath(value, path);
    publicValue = deletePath(publicValue, path);
    if (v !== undefined && v !== null && v !== "" && v !== SECRET_SENTINEL) {
      // A keyed list's secret is stored under the entry's id; an entry
      // without a usable one has nowhere safe to keep it.
      const target = storedPath(key, value, path);
      if (target === null) continue;
      // Start a keyed list as an object, so a numeric id is a key, not an index.
      secretValue = setPath(secretValue ?? (keyed ? { [keyed.list]: {} } : {}), target, v);
    }
  }
  return { publicValue: publicValue as Json, secretValue };
}

/**
 * Inject the sentinel wherever a secret must not reach the browser (for GET
 * / PUT responses). Two cases trigger masking at a given path:
 *   1. A stored secret exists at that path (the expected, steady-state case).
 *   2. The incoming `value` itself carries a non-empty raw value at that path
 *      — defense in depth against a raw secret being re-planted directly into
 *      `settings` (e.g. by seed SQL, or a stale client doing a direct
 *      PostgREST write) even though `getStoredSecrets` found nothing.
 * Case 2 masks the value but does NOT persist it as a secret — `getMergedSetting`
 * (server-side) still returns the raw value from `settings` until the next
 * boot migration sweeps it out. If the masked value later round-trips through
 * PUT, `splitSecrets` drops the sentinel from the public value and does not
 * treat it as a real secret to store, so the field converges to "unset,
 * reconnect required" rather than silently persisting garbage — the safe
 * direction to fail in.
 */
export function applySentinels(
  key: string,
  value: unknown,
  secrets: unknown
): unknown {
  const paths = SECRET_FIELDS[key];
  if (!paths || value === null || value === undefined) return value;
  const byId = keyedSecrets(key, value, secrets);
  let out = value;
  for (const path of paths.flatMap((p) => expandPaths(value, p))) {
    const target = storedPath(key, value, path);
    const stored = target === null ? undefined : getPath(byId, target);
    const hasStored = stored !== undefined && stored !== null && stored !== "";
    const incoming = getPath(value, path);
    const hasRawIncoming =
      incoming !== undefined &&
      incoming !== null &&
      incoming !== "" &&
      incoming !== SECRET_SENTINEL;
    if (hasStored || hasRawIncoming) {
      out = setPath(out, path, SECRET_SENTINEL);
    }
  }
  return out;
}

/**
 * Turn the sentinels a client is handing back into the real values again.
 *
 * `applySentinels` masks a secret on the way out, so every settings page
 * holds `__secret_stored__` where a password should be and sends it back
 * untouched when the user saves something else on the same page. Without
 * this step `splitSecrets` then deletes that path from the public value and
 * declines to store the sentinel — correct in isolation, and between the two
 * of them the real secret is gone. Silently: no error, nothing in the log,
 * and the settings page still shows a filled-in password field, because a
 * sentinel is what it would show either way.
 *
 * The comment on `applySentinels` reasoned that this was survivable because
 * a raw value left in `settings` lasts "until the next boot migration sweeps
 * it out". No such sweep exists. So for the installations that shape
 * describes — anything configured before credentials moved to
 * `integration_secrets`, where the password is still sitting inline in
 * `settings` — the first save on that page destroyed it.
 *
 * `previous` is the merged value (`getMergedSetting`), which is the real
 * secret whether it is already in `integration_secrets` or still inline in
 * `settings`. That second case is what makes this a migration as well as a
 * fix: the value gets written to `integration_secrets` where it belongs.
 *
 * A path is only dropped when nothing is known at it, which stays the
 * "unset, reconnect required" outcome for a genuinely absent secret.
 */
export function resolveSentinels(
  key: string,
  value: unknown,
  previous: unknown
): unknown {
  const paths = SECRET_FIELDS[key];
  if (!paths || value === null || value === undefined) return value;

  // Explicitly unknown: the guard above narrows `value` to `{}`, and
  // deletePath returns unknown, so an inferred type will not hold both.
  let out: unknown = value;
  for (const path of paths.flatMap((p) => expandPaths(value, p))) {
    if (getPath(value, path) !== SECRET_SENTINEL) continue;

    const real = previousAt(key, value, previous, path);
    const hasReal =
      real !== undefined && real !== null && real !== "" && real !== SECRET_SENTINEL;

    out = hasReal ? setPath(out, path, real) : deletePath(out, path);
  }
  return out;
}

/**
 * What `previous` holds at `path` of `value`. For a keyed list that is the
 * entry with the same id, wherever it was in the list before — never the
 * entry that used to be at the same position, which after a removal or a
 * reorder is another camera.
 */
function previousAt(key: string, value: unknown, previous: unknown, path: string): unknown {
  const keyed = KEYED_SECRET_LISTS[key];
  const parts = path.split(".");
  if (!keyed || parts[0] !== keyed.list || !/^\d+$/.test(parts[1] ?? "")) return getPath(previous, path);
  const id = listIds(key, value)[Number(parts[1])];
  if (!id) return undefined;
  const at = listIds(key, previous).indexOf(id);
  if (at === -1) return undefined;
  return getPath(previous, [keyed.list, String(at), ...parts.slice(2)].join("."));
}

/** Merge real stored secrets back into a public value (server-side use). */
export function mergeSecrets(key: string, value: unknown, secrets: unknown): unknown {
  const paths = SECRET_FIELDS[key];
  if (!paths || value === null || value === undefined) return value;
  const keyed = KEYED_SECRET_LISTS[key];
  const byId = keyedSecrets(key, value, secrets);
  let out = value;
  for (const path of paths.flatMap((p) => expandPaths(value, p))) {
    const target = storedPath(key, value, path);
    if (target === null) continue;
    const stored = getPath(byId, target);
    if (stored === undefined) continue;
    // A password goes into the camera's own `auth` (or `webrtc_config`), and
    // only while the camera has one: never a credentials object made of a
    // password alone for a camera whose sign-in was removed.
    if (keyed && !isObject(getPath(out, path.split(".").slice(0, -1).join(".")))) continue;
    out = setPath(out, path, stored);
  }
  return out;
}

export async function getStoredSecrets(
  familyId: string,
  key: string
): Promise<JsonObject | null> {
  const supabase = createAdminClient();
  const { data } = await supabase
    .from("integration_secrets")
    .select("value")
    .eq("family_id", familyId)
    .eq("key", key)
    .maybeSingle();
  return (data?.value as JsonObject) ?? null;
}

/**
 * The one call server routes should use: the setting's value with real
 * secrets merged back in. Returns null when the setting row doesn't exist.
 */
export async function getMergedSetting<T>(
  familyId: string,
  key: string
): Promise<T | null> {
  const supabase = createAdminClient();
  const { data } = await supabase
    .from("settings")
    .select("value")
    .eq("family_id", familyId)
    .eq("key", key)
    .maybeSingle();
  if (!data || data.value === null || data.value === undefined) return null;
  const secrets = await getStoredSecrets(familyId, key);
  return mergeSecrets(key, data.value, secrets) as T;
}

/**
 * The secrets row after storing `secretValue` (from `splitSecrets`) over
 * `existing`: per path, not shallow — except a keyed list, which is replaced
 * whole, so that what is not in it (a camera that was removed, a password
 * that was cleared) is not kept. A row still in the old list shape is stored
 * by id from then on.
 */
export function mergeStoredSecrets(key: string, existing: JsonObject, secretValue: JsonObject): JsonObject {
  let merged: JsonObject = existing;
  const keyed = KEYED_SECRET_LISTS[key];
  if (keyed) {
    const list = secretValue[keyed.list];
    merged = { ...existing, [keyed.list]: isObject(list) ? list : {} };
  }
  for (const path of (SECRET_FIELDS[key] ?? []).flatMap((p) => expandPaths(secretValue, p))) {
    const v = getPath(secretValue, path);
    if (v !== undefined) merged = setPath(merged, path, v);
  }
  return merged;
}

/** Deep-merge new secret paths into the stored row (per-path, not shallow). */
export async function upsertSecrets(
  familyId: string,
  key: string,
  secretValue: JsonObject
): Promise<void> {
  const supabase = createAdminClient();
  const existing = (await getStoredSecrets(familyId, key)) ?? {};
  const merged = mergeStoredSecrets(key, existing, secretValue);
  const { error } = await supabase.from("integration_secrets").upsert(
    {
      family_id: familyId,
      key,
      value: asJson(merged),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "family_id,key" }
  );
  if (error) throw new Error(`Failed to store secrets for ${key}: ${error.message}`);
}

export async function deleteSecrets(familyId: string, key: string): Promise<void> {
  const supabase = createAdminClient();
  const { error } = await supabase
    .from("integration_secrets")
    .delete()
    .eq("family_id", familyId)
    .eq("key", key);
  if (error) throw new Error(`Failed to delete secrets for ${key}: ${error.message}`);
}
