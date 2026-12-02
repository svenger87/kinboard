/**
 * Which columns of `devices` leave the server.
 *
 * A device's identifiers — `hardware_id`, the random id a browser keeps in
 * its own storage, and the `fingerprint` / `fingerprint_history` derived
 * from it — are what /api/session/recognize and /api/session/resume check
 * before they hand out a session. They stay on the server: the browser
 * roles have no privilege on them (migrations/106_device_identifier_columns.sql),
 * and no route returns them.
 *
 * Everything the browser may read about a device is named here, once, and
 * the migration grants exactly this list. PostgREST refuses `select=*` on a
 * table with columns the role may not read, so every browser query of
 * `devices` selects DEVICE_SELECT, and every route that answers with a
 * device row passes it through toClientDevice.
 *
 * A column added to `devices` later reaches nobody until it is added here
 * and to a migration's grant: e2e/device-identifier-columns.spec.ts
 * compares this list with the migration and with the database, and names
 * the column it finds in one and not the other.
 */
import type { Database } from "@/types/database.generated";
import type { Device } from "@/types/database";

type DeviceRow = Database["public"]["Tables"]["devices"]["Row"];

/** Server-only: never selected by the browser, never in a response. */
export const DEVICE_SERVER_ONLY_COLUMNS = ["hardware_id", "fingerprint", "fingerprint_history"] as const;

export type DeviceServerOnlyColumn = (typeof DEVICE_SERVER_ONLY_COLUMNS)[number];

/** Every other column, in table order. */
export const DEVICE_CLIENT_COLUMNS = [
  "id",
  "family_id",
  "name",
  "user_agent",
  "is_kiosk",
  "has_presence_sensor",
  "last_seen",
  "created_at",
  "person_id",
  "screen",
  "layout_id",
  "display_policy",
] as const satisfies readonly Exclude<keyof DeviceRow, DeviceServerOnlyColumn>[];

// Every column is in one list or the other: a column the generated types
// gain and neither list names fails to compile here.
type Unlisted = Exclude<keyof DeviceRow, DeviceServerOnlyColumn | (typeof DEVICE_CLIENT_COLUMNS)[number]>;
const everyColumnListed: [Unlisted] extends [never] ? true : Unlisted = true;
void everyColumnListed;

type Join<T extends readonly string[]> = T extends readonly [infer H extends string, ...infer R extends readonly string[]]
  ? R extends readonly [] ? H : `${H},${Join<R>}`
  : "";

/**
 * The PostgREST select for a device row in the browser: the list above,
 * spelled out so the typed client infers the row (Join checks it is the same).
 */
export const DEVICE_SELECT: Join<typeof DEVICE_CLIENT_COLUMNS> =
  "id,family_id,name,user_agent,is_kiosk,has_presence_sensor,last_seen,created_at,person_id,screen,layout_id,display_policy";

/** The browser's columns of a row read with the service role, and nothing else. */
export function toClientDevice(row: Record<string, unknown>): Device {
  const out: Record<string, unknown> = {};
  for (const col of DEVICE_CLIENT_COLUMNS) {
    if (col in row) out[col] = row[col];
  }
  return out as Device;
}
