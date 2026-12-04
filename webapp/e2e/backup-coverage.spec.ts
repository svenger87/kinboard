import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { remapIdsInJson } from "../src/lib/backup/remap-json";
import { restoredPhotoKey } from "../src/lib/backup/photo-files";

/**
 * What "Download backup" carries, held against the schema (#698).
 *
 * A restore rewrites every row to a fresh id, so every column that holds
 * another row's id has to be remapped — or it points at nothing on another
 * install (a foreign-key failure that rolls the whole restore back) and at
 * the wrong row on the same one. Twice a column was added without that:
 * events.series_id (the series itself was never exported, so any family
 * with a repeating event could not restore at all) and todos.last_completed_by
 * / rotation_person_ids. And tables get added that the export never learns
 * about.
 *
 * So this compares, without a database:
 *   - the export's tables with the import's (the same list, both ways);
 *   - every table with a family_id with the export, except the allow-list
 *     below, each entry with its reason;
 *   - every foreign key and uuid[] column of an exported table with the
 *     import's remap lists.
 *
 * The schema facts come from src/types/database.generated.ts (tables,
 * columns, foreign keys; CI regenerates it from the migrations and fails on
 * any difference) and, for uuid[] (which the types render as string[] like
 * any text[]), from the migrations themselves.
 */

const ROOT = join(__dirname, "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

/**
 * Family tables deliberately not in the backup. A new family table fails the
 * guard until it is exported or added here with its reason.
 */
const NOT_EXPORTED: Record<string, string> = {
  // This install's devices and what hangs off them. A backup is restored on
  // another install, where those devices join again.
  devices: "devices join the restored family again",
  device_sessions: "sign-ins belong to this install's devices",
  push_subscriptions: "browser push endpoints of this install's devices",
  notification_preferences: "per device",
  scheduled_notifications: "per device, rebuilt from the data",
  notification_logs: "delivery log of this install",
  device_notifications: "per device",
  camera_takeovers: "names this install's devices",
  // Credentials and connections: never in a file a person downloads.
  oauth_credentials: "secret; reconnect after a restore",
  integration_secrets: "secret; reconnect after a restore",
  integration_tokens: "secret; reconnect after a restore",
  integration_clients: "connected assistants; reconnect after a restore",
  oauth_authorization_requests: "short-lived sign-in handshakes",
  integration_idempotency: "short-lived replay guard",
  integration_sync_runs: "sync run log of this install",
  bring_removals: "Bring! sync bookkeeping; the restored family syncs afresh",
  // Derived or short-lived state of this install.
  domain_events: "event log of this install",
  assistant_action_requests: "short-lived requests waiting for a decision",
  attention_items: "worked out from the family's data by the rules",
  school_holidays: "fetched from the source; the restored family is due at once",
  kept_images: "the export writes the pictures' source addresses instead",
};

/**
 * Foreign-key columns of an exported table that the import deliberately
 * neither remaps nor nulls, each with the reason.
 */
const COLUMN_EXCEPTIONS: Record<string, string> = {
  // RFC-017: the request is per child; dropOldRedemptionAccount removes the
  // account, and the database fills it from the child while the column lasts.
  "point_redemptions.account_id": "dropped by normalize, filled by the database",
};

interface SchemaTable {
  columns: Map<string, string>;
  fks: Array<{ columns: string[]; references: string }>;
}

function schemaTables(): Map<string, SchemaTable> {
  const src = read("src/types/database.generated.ts");
  const body = src.slice(src.indexOf("    Tables: {"), src.indexOf("    Views:"));
  const tables = new Map<string, SchemaTable>();
  for (const block of body.split(/\n      (?=[a-z_0-9]+: \{\n)/).slice(1)) {
    const name = block.slice(0, block.indexOf(":"));
    const row = block.slice(block.indexOf("Row: {"), block.indexOf("Insert: {"));
    const columns = new Map<string, string>();
    for (const m of row.matchAll(/\n {10}(\w+): ([^\n]+)/g)) columns.set(m[1], m[2].trim());
    const fks: SchemaTable["fks"] = [];
    for (const m of block.matchAll(/columns: \[([^\]]*)\]\s*isOneToOne: \w+\s*referencedRelation: "(\w+)"/g)) {
      fks.push({ columns: [...m[1].matchAll(/"(\w+)"/g)].map((c) => c[1]), references: m[2] });
    }
    tables.set(name, { columns, fks });
  }
  return tables;
}

/** table.column for every uuid[] column the migrations declare. */
function uuidArrayColumns(tables: Map<string, SchemaTable>): Set<string> {
  const found = new Set<string>();
  const dir = join(ROOT, "docker", "migrations");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    const sql = readFileSync(join(dir, file), "utf8");
    for (const m of sql.matchAll(/\b(\w+)\s+UUID\[\]/gi)) {
      // The table is the one the nearest CREATE/ALTER TABLE before it names.
      const before = sql.slice(0, m.index);
      const owners = [...before.matchAll(/(?:CREATE|ALTER)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:ONLY\s+)?(?:public\.)?(\w+)/gi)];
      const table = owners.at(-1)?.[1];
      // Function parameters and return types match the pattern too; only a
      // real column of that table, typed as an array, counts.
      if (table && tables.get(table)?.columns.get(m[1])?.startsWith("string[]")) found.add(`${table}.${m[1]}`);
    }
  }
  return found;
}

interface ImportSpec {
  table: string;
  hasOwnId: boolean;
  hasFamilyId: boolean;
  requiredFks: string[];
  nullableFks: string[];
  forceNullColumns: string[];
  arrayFks: string[];
}

function importSpecs(): ImportSpec[] {
  const src = read("src/app/api/import/route.ts");
  const start = src.indexOf("const TABLE_SPECS: TableSpec[] = [");
  const list = src.slice(start, src.indexOf("\n];", start));
  const parts = list.split(/(?=\bspec\(")/).slice(1);
  const names = (part: string, key: string) => {
    const m = part.match(new RegExp(`\\b${key}:\\s*\\[([^\\]]*)\\]`));
    return m ? [...m[1].matchAll(/"(\w+)"/g)].map((c) => c[1]) : [];
  };
  return parts.map((part) => ({
    table: part.match(/^spec\("(\w+)"/)![1],
    hasOwnId: !/\bhasOwnId:\s*false/.test(part),
    hasFamilyId: !/\bhasFamilyId:\s*false/.test(part),
    requiredFks: names(part, "requiredFks"),
    nullableFks: names(part, "nullableFks"),
    forceNullColumns: names(part, "forceNullColumns"),
    arrayFks: names(part, "arrayFks"),
  }));
}

function exportedTables(): string[] {
  const src = read("src/app/api/export/route.ts");
  const start = src.indexOf("      data: {");
  const block = src.slice(start + "      data: {".length, src.indexOf("\n      },", start));
  return [...block.matchAll(/^\s*(\w+),?\s*$/gm)].map((m) => m[1]);
}

const tables = schemaTables();
const specs = importSpecs();
const exported = exportedTables();
const familyTables = [...tables].filter(([, t]) => t.columns.has("family_id")).map(([name]) => name);

test.describe("the backup against the schema", () => {
  test("the parsers find what they read", () => {
    // A parser that silently finds nothing would make every check below pass.
    expect(tables.size).toBeGreaterThan(50);
    expect(tables.get("todos")?.fks.length).toBeGreaterThan(2);
    expect(specs.length).toBeGreaterThan(25);
    expect(exported.length).toBeGreaterThan(25);
    const arrays = uuidArrayColumns(tables);
    expect(arrays).toContain("meal_plan_entries.attendees");
    expect(arrays).toContain("todos.rotation_person_ids");
  });

  test("the import restores exactly the tables the export writes", () => {
    expect(specs.map((s) => s.table).sort()).toEqual([...exported].sort());
  });

  test("every family table is in the backup or on the allow-list with its reason", () => {
    const missing = familyTables.filter((t) => !exported.includes(t) && !NOT_EXPORTED[t]);
    expect(missing, "family tables neither exported nor allow-listed").toEqual([]);
    // An allow-list entry for a table that is gone, or that is exported after
    // all, is a stale entry.
    const stale = Object.keys(NOT_EXPORTED).filter((t) => !tables.has(t) || exported.includes(t));
    expect(stale, "stale allow-list entries").toEqual([]);
  });

  test("family_id is rewritten exactly where the table has one", () => {
    for (const s of specs) {
      expect(s.hasFamilyId, `${s.table}.hasFamilyId`).toBe(tables.get(s.table)!.columns.has("family_id"));
      expect(s.hasOwnId, `${s.table}.hasOwnId`).toBe(tables.get(s.table)!.columns.has("id"));
    }
  });

  test("every foreign key of an exported table is remapped, or nulled when its target is not exported", () => {
    const problems: string[] = [];
    for (const s of specs) {
      const remapped = new Set([...s.requiredFks, ...s.nullableFks]);
      const nulled = new Set(s.forceNullColumns);
      for (const fk of tables.get(s.table)!.fks) {
        for (const column of fk.columns) {
          const where = `${s.table}.${column} -> ${fk.references}`;
          if (COLUMN_EXCEPTIONS[`${s.table}.${column}`]) continue;
          if (column === "family_id" && fk.references === "families") continue;
          if (remapped.has(column)) {
            // Remapping to a table the backup doesn't carry can only ever fail.
            if (!exported.includes(fk.references)) problems.push(`${where}: remapped, but ${fk.references} is not exported`);
          } else if (!nulled.has(column)) {
            problems.push(`${where}: neither remapped nor nulled`);
          } else if (exported.includes(fk.references)) {
            problems.push(`${where}: nulled although ${fk.references} is exported`);
          }
        }
      }
      for (const column of [...remapped, ...nulled, ...s.arrayFks]) {
        if (!tables.get(s.table)!.columns.has(column)) problems.push(`${s.table}.${column}: listed, but no such column`);
      }
    }
    expect(problems).toEqual([]);
  });

  test("every uuid[] column of an exported table is remapped element by element", () => {
    const arrays = uuidArrayColumns(tables);
    const problems: string[] = [];
    for (const s of specs) {
      for (const column of tables.get(s.table)!.columns.keys()) {
        if (arrays.has(`${s.table}.${column}`) && !s.arrayFks.includes(column)) {
          problems.push(`${s.table}.${column}: uuid[] not in arrayFks`);
        }
      }
      for (const column of s.arrayFks) {
        if (!arrays.has(`${s.table}.${column}`)) problems.push(`${s.table}.${column}: in arrayFks, but not a uuid[] column`);
      }
    }
    expect(problems).toEqual([]);
  });

  test("the allow-list holds no column exception for a table that isn't exported", () => {
    for (const key of Object.keys(COLUMN_EXCEPTIONS)) {
      expect(exported, key).toContain(key.split(".")[0]);
    }
  });
});

test.describe("ids inside JSON and photo keys", () => {
  const OLD_ANNA = "11111111-1111-4111-8111-111111111111";
  const NEW_ANNA = "22222222-2222-4222-8222-222222222222";
  const OLD_LAYOUT = "33333333-3333-4333-8333-333333333333";
  const NEW_LAYOUT = "44444444-4444-4444-8444-444444444444";
  const CAMERA = "55555555-5555-4555-8555-555555555555";
  const map = new Map([[OLD_ANNA, NEW_ANNA], [OLD_LAYOUT, NEW_LAYOUT]]);
  const resolve = (id: string) => map.get(id);

  test("a Home layout's per-child widget follows the restored person, id and option alike", () => {
    const item = { id: `schedule:${OLD_ANNA}`, widget: "schedule", x: 0, y: 0, w: 8, h: 8, text: "m", options: { personId: OLD_ANNA } };
    expect(remapIdsInJson([item], resolve)).toEqual([{ ...item, id: `schedule:${NEW_ANNA}`, options: { personId: NEW_ANNA } }]);
  });

  test("the default layouts name the restored layouts; maps keyed by a person are rekeyed", () => {
    expect(remapIdsInJson({ portrait: OLD_LAYOUT, landscape: null }, resolve)).toEqual({ portrait: NEW_LAYOUT, landscape: null });
    expect(remapIdsInJson({ [OLD_ANNA]: { shown: true } }, resolve)).toEqual({ [NEW_ANNA]: { shown: true } });
  });

  test("a UUID that is not a row of the backup is left alone", () => {
    const cameras = { cameras: [{ id: CAMERA, name: "Door", port: 554 }] };
    expect(remapIdsInJson(cameras, resolve)).toEqual(cameras);
  });

  test("a photo key moves to the restored family only from under the backup's own family", () => {
    expect(restoredPhotoKey("old-fam/1700000000000-abc123.jpg", "old-fam", "new-fam")).toBe("new-fam/1700000000000-abc123.jpg");
    expect(restoredPhotoKey("other-fam/1700000000000-abc123.jpg", "old-fam", "new-fam")).toBeNull();
    expect(restoredPhotoKey("old-fam/", "old-fam", "new-fam")).toBeNull();
    expect(restoredPhotoKey(null, "old-fam", "new-fam")).toBeNull();
  });
});

test("files are taken from the server's folder only for a caller who may have them, and never on a failed lookup", async () => {
  const { diskFileAccess } = await import("../src/lib/backup/photo-files");
  const base = { lookupFailed: false, familyExists: true, familiesAtStart: 3, sessionFamily: "a", backupFamily: "a" };
  expect(diskFileAccess(base)).toBe(true);
  expect(diskFileAccess({ ...base, sessionFamily: "b" })).toBe("not_signed_in");
  expect(diskFileAccess({ ...base, sessionFamily: null })).toBe("not_signed_in");
  expect(diskFileAccess({ ...base, lookupFailed: true })).toBe("unchecked");
  expect(diskFileAccess({ ...base, lookupFailed: true, familyExists: false, familiesAtStart: 0 })).toBe("unchecked");
  // Not on this server: only the install's first family takes them (a move).
  expect(diskFileAccess({ ...base, familyExists: false })).toBe("unknown_family");
  expect(diskFileAccess({ ...base, familyExists: false, familiesAtStart: null })).toBe("unknown_family");
  expect(diskFileAccess({ ...base, familyExists: false, familiesAtStart: 0, sessionFamily: null })).toBe(true);
});
