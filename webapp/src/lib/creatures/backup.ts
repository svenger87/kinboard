/**
 * Backups across the RFC-017 data move (/api/import). Pure, so the specs can
 * run it on a payload without a database.
 */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * A redemption from a backup made before RFC-017 names an account, not a
 * child. Its child is the account's person in the same backup; the ids are
 * the backup's own, remapped afterwards like every other reference.
 */
export function personForOldRedemptions(data: Record<string, unknown[] | undefined>): void {
  const personOfAccount = new Map<string, string>();
  for (const a of data.pocket_money_accounts ?? []) {
    if (isRecord(a) && typeof a.id === "string" && typeof a.person_id === "string") {
      personOfAccount.set(a.id, a.person_id);
    }
  }
  for (const r of data.point_redemptions ?? []) {
    if (isRecord(r) && typeof r.person_id !== "string" && typeof r.account_id === "string") {
      const person = personOfAccount.get(r.account_id);
      if (person) r.person_id = person;
    }
  }
}

/**
 * Whether the backup was made with creatures in it. Absent means older than
 * RFC-017: its creatures are derived from its accounts. Present, even empty,
 * means a family's own choice, taken as it is.
 */
export function backupHasCreatures(data: Record<string, unknown>): boolean {
  return Array.isArray(data.creatures);
}

/**
 * The creature's columns that lived on `pocket_money_accounts` until RFC-017
 * (migrations/070, 072 and 073). Every export made before RFC-017 §7 step 5
 * dropped them carries them on each account row -- the export is `select *`
 * -- so the import takes them off before the account is written: a column
 * the database no longer has would fail the whole restore.
 */
export const OLD_ACCOUNT_CREATURE_COLUMNS = [
  "avatar_species",
  "avatar_style",
  "avatar_look",
  "best_tier",
  "last_seen_tier",
  "reward_mode",
] as const;

export function dropOldAccountCreatureColumns(row: Record<string, unknown>): void {
  for (const column of OLD_ACCOUNT_CREATURE_COLUMNS) delete row[column];
}

/**
 * A request's account (point_redemptions.account_id), kept beside person_id
 * for one release after RFC-017 and read by nothing since. Taken off a
 * restored request for the same reason as the account's creature columns.
 */
export function dropOldRedemptionAccount(row: Record<string, unknown>): void {
  delete row.account_id;
}

function tier(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? Math.min(8, Math.max(1, Math.trunc(n))) : 1;
}

/**
 * A backup from before RFC-017 has no creatures: derive them from its own
 * accounts, by the rule migrations/074_pocket_money_creatures_out.sql's
 * creatures_from_accounts() applied to live data, so a restored child has the
 * creature they had:
 *
 *   one per CHILD's account (people.is_child in the same backup), with the
 *   account's species, style, look and stages, the shop on, growing with
 *   points where reward_mode was 'points' and with money otherwise, and
 *   switched on unless the backup's enabled_plugins turned pocket money off.
 *
 * Done on the payload, before anything is written, rather than by calling
 * creatures_from_accounts() on the restored accounts afterwards: that read the
 * old account columns, which RFC-017 §7 step 5 drops. The rows land in
 * `data.creatures` and are remapped and normalised like a newer backup's.
 * A backup that carries the key, even empty, is left as it is.
 */
export function creaturesForOldBackup(data: Record<string, unknown[] | undefined>): void {
  if (backupHasCreatures(data)) return;
  const children = new Set<string>();
  for (const p of data.people ?? []) {
    if (isRecord(p) && typeof p.id === "string" && p.is_child === true) children.add(p.id);
  }
  const pocketMoneyOff = (data.settings ?? []).some(
    (s) => isRecord(s) && s.key === "enabled_plugins" && isRecord(s.value) && s.value["pocket-money"] === false,
  );
  const creatures: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const a of data.pocket_money_accounts ?? []) {
    if (!isRecord(a) || typeof a.person_id !== "string") continue;
    if (!children.has(a.person_id) || seen.has(a.person_id)) continue;
    seen.add(a.person_id);
    creatures.push({
      person_id: a.person_id,
      species: typeof a.avatar_species === "string" && a.avatar_species ? a.avatar_species : "dragon",
      style: a.avatar_style ?? "classic",
      look: isRecord(a.avatar_look) ? a.avatar_look : {},
      best_tier: tier(a.best_tier),
      last_seen_tier: tier(a.last_seen_tier),
      grows_with: a.reward_mode === "points" ? "points" : "money",
      shop_enabled: true,
      enabled: !pocketMoneyOff,
    });
  }
  data.creatures = creatures;
}
