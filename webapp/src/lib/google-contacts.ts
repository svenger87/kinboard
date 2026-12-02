import { createHash } from "node:crypto";
import { storedDateHasYear, yearlessBirthdayDate } from "@/lib/birthday";
import { MAX_NAME_LENGTH, sameBirthday, type ContactBirthday, type ExistingBirthday } from "@/lib/contacts-import";

/**
 * Birthdays from Google Contacts (#625, second half): the pure part. What a
 * People API person turns into, and what one run of the sync does with the
 * family's list (planContactsSync). The run itself — reading Google, keeping
 * photos, writing rows — is lib/google-contacts-sync.ts.
 *
 * The sync is one way, Google → Tiedenwerk, for the contacts of ONE label
 * the family picks, and what the family does here wins:
 *
 *   - a contact with a birthday and no row yet gets one;
 *   - a row the sync wrote follows the contact's later changes (name, date,
 *     photo);
 *   - a row edited here (its name, date or photo no longer what the sync
 *     wrote) is detached: contact_sync set to NULL, never touched again;
 *   - a row deleted here is left alone while it is in the recycle bin, and
 *     once it is deleted for real a database trigger keeps a tombstone for
 *     the contact (birthday_contact_tombstones, migration 103), so it is not
 *     brought back after the bin is emptied either;
 *   - a birthday already in the list under the same name and day — typed in,
 *     or imported from a Google export before — is adopted rather than added
 *     twice: it gets the contact's resourceName and is followed from then on;
 *   - a contact that leaves the label, or loses its birthday in Google, leaves
 *     the row as it is. Nothing here ever deletes a birthday.
 */

export const CONTACTS_SCOPE = "https://www.googleapis.com/auth/contacts.readonly";

/** Whether the family's Google connection was granted the contacts scope (the callback stores `scopes`). */
export function hasContactsScope(googleSettings: unknown): boolean {
  const scopes = (googleSettings as { scopes?: unknown } | null)?.scopes;
  return Array.isArray(scopes) && scopes.includes(CONTACTS_SCOPE);
}

/** settings `google_contacts`: what the family chose. */
export interface GoogleContactsSettings {
  enabled: boolean;
  /** The label: a contactGroups resourceName, e.g. "contactGroups/1a2b3c" or "contactGroups/myContacts". */
  group: string | null;
  group_name: string | null;
}

/** settings `google_contacts_state`: written by the sync only. */
export interface GoogleContactsState {
  last_sync: string | null;
  error: "needs_scope" | "needs_reauth" | "group_missing" | "api_disabled" | "failed" | null;
  counts: SyncCounts | null;
}

export interface SyncCounts {
  contacts: number;
  added: number;
  updated: number;
  adopted: number;
  unchanged: number;
  detached: number;
  noBirthday: number;
}

export function readContactsSettings(value: unknown): GoogleContactsSettings {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    enabled: v.enabled === true,
    group: typeof v.group === "string" && /^contactGroups\/[A-Za-z0-9_-]{1,100}$/.test(v.group) ? v.group : null,
    group_name: typeof v.group_name === "string" ? v.group_name.slice(0, 200) : null,
  };
}

export function readContactsState(value: unknown): GoogleContactsState {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    last_sync: typeof v.last_sync === "string" ? v.last_sync : null,
    error: (["needs_scope", "needs_reauth", "group_missing", "api_disabled", "failed"] as const).find((e) => e === v.error) ?? null,
    counts: v.counts && typeof v.counts === "object" ? (v.counts as SyncCounts) : null,
  };
}

/** The part of a People API person the sync reads (personFields=names,birthdays,photos). */
export interface PeoplePerson {
  resourceName?: string | null;
  names?: { displayName?: string | null; metadata?: { primary?: boolean | null } | null }[] | null;
  birthdays?: {
    date?: { year?: number | null; month?: number | null; day?: number | null } | null;
    metadata?: { primary?: boolean | null } | null;
  }[] | null;
  photos?: { url?: string | null; default?: boolean | null; metadata?: { primary?: boolean | null } | null }[] | null;
}

/** A contact the sync can use: one with a name and a birthday. */
export interface SyncContact {
  resource: string;
  birthday: ContactBirthday;
  /** A real photo's link (never Google's generated letter, which the API marks `default`), at 512 px. */
  photoUrl: string | null;
}

const primaryFirst = <T extends { metadata?: { primary?: boolean | null } | null }>(items: T[] | null | undefined): T[] =>
  [...(items ?? [])].sort((a, b) => Number(!!b.metadata?.primary) - Number(!!a.metadata?.primary));

const leap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** A person as the sync uses it, or null without a name or a usable birthday. `today` is the family's `YYYY-MM-DD`. */
export function contactFromPerson(person: PeoplePerson, today: string): SyncContact | null {
  const resource = person.resourceName ?? "";
  if (!/^people\/[A-Za-z0-9_-]{1,200}$/.test(resource)) return null;
  const name = (primaryFirst(person.names).find((n) => n.displayName?.trim())?.displayName ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME_LENGTH);
  if (!name) return null;

  const thisYear = Number(today.slice(0, 4));
  let birthday: ContactBirthday | null = null;
  for (const b of primaryFirst(person.birthdays)) {
    const month = b.date?.month ?? 0;
    const day = b.date?.day ?? 0;
    let year: number | null = b.date?.year ?? null;
    if (!year || year < 1900 || year > thisYear) year = null;
    const days = [31, year === null || leap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (month < 1 || month > 12 || day < 1 || day > days[month - 1]) continue;
    const md = `${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (year !== null && `${year}-${md}` > today) year = null;
    birthday = { name, month, day, year };
    break;
  }
  if (!birthday) return null;

  const photo = primaryFirst(person.photos).find((p) => !p.default && typeof p.url === "string" && /^https:\/\//i.test(p.url));
  return { resource, birthday, photoUrl: photo?.url ? largerPhoto(photo.url) : null };
}

/** Google's photo links end in a size (`=s100`); ask for the size the birthday keeps. */
export function largerPhoto(url: string): string {
  return /=s\d+(-[a-z0-9-]+)?$/i.test(url) ? url.replace(/=s\d+(-[a-z0-9-]+)?$/i, "=s512$1") : url;
}

/** The stored date for a contact's birthday. */
export function syncDate(b: ContactBirthday): string {
  return b.year === null
    ? yearlessBirthdayDate(b.month, b.day)
    : `${b.year}-${String(b.month).padStart(2, "0")}-${String(b.day).padStart(2, "0")}`;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 32);

/** What `contact_sync.row` holds: the row as the sync wrote it. */
export const rowHash = (r: { name: string; date: string; image_url: string | null }) =>
  hash(`${r.name}\n${String(r.date).slice(0, 10)}\n${r.image_url ?? ""}`);
/** What `contact_sync.photo` holds: the contact's photo link the row's photo came from. */
export const photoHash = (url: string | null) => (url ? hash(url) : "");
/** What `contact_sync.src` holds: the contact as last applied, so a run only writes what changed in Google. */
export const contactHash = (c: SyncContact) =>
  hash(`${c.birthday.name}\n${c.birthday.year ?? ""}-${c.birthday.month}-${c.birthday.day}\n${c.photoUrl ?? ""}`);

/**
 * The date to write for a contact into an existing row: the contact's, except
 * that a year the row knows is not thrown away because Google has none (a
 * birthday adopted from the list, entered with its year here).
 */
export function updatedDate(contact: SyncContact, rowDate: string, rowYearKnown: boolean): string {
  const next = syncDate(contact.birthday);
  if (contact.birthday.year !== null || !rowYearKnown) return next;
  return `${String(rowDate).slice(0, 4)}${next.slice(4)}`;
}

export interface SyncRow {
  id: string;
  name: string;
  date: string;
  image_url: string | null;
  year_known: boolean | null;
  deleted_at: string | null;
  contact_source: string | null;
  contact_sync: { row?: string; src?: string; photo?: string } | null;
}

export type SyncAction =
  | { kind: "create"; contact: SyncContact }
  | { kind: "update"; row: SyncRow; contact: SyncContact; date: string; photoChanged: boolean }
  | { kind: "adopt"; row: SyncRow; contact: SyncContact }
  | { kind: "detach"; id: string };

export interface SyncPlan {
  actions: SyncAction[];
  counts: SyncCounts;
}

/**
 * One run, decided: the contacts of the label (those with a name and a
 * birthday), the family's birthdays (all of them, the binned ones included)
 * and the contacts whose birthday it deleted for good (the tombstones).
 */
export function planContactsSync(
  contacts: readonly SyncContact[],
  rows: readonly SyncRow[],
  tombstones: ReadonlySet<string>,
  today: string,
  totalContacts: number = contacts.length,
): SyncPlan {
  const yearKnown = (r: SyncRow) => storedDateHasYear(String(r.date), today, r.year_known);
  const counts: SyncCounts = {
    contacts: totalContacts,
    added: 0, updated: 0, adopted: 0, unchanged: 0, detached: 0,
    noBirthday: Math.max(0, totalContacts - contacts.length),
  };
  const actions: SyncAction[] = [];
  const bySource = new Map(rows.filter((r) => r.contact_source).map((r) => [r.contact_source!, r]));
  // Rows a contact could be adopted into: live, not synced, not adopted already in this run.
  const free = rows.filter((r) => !r.contact_source && !r.deleted_at);
  const seen = new Set<string>();

  for (const contact of contacts) {
    if (seen.has(contact.resource)) continue;
    seen.add(contact.resource);
    const row = bySource.get(contact.resource);

    if (row) {
      if (row.deleted_at) {
        // Deleted here, in the recycle bin: left alone (restoring it resumes the sync).
        counts.detached++;
        continue;
      }
      if (!row.contact_sync?.row) {
        counts.detached++;
        continue;
      }
      if (rowHash(row) !== row.contact_sync.row) {
        // Edited here since the sync wrote it: from now on it is the family's.
        actions.push({ kind: "detach", id: row.id });
        counts.detached++;
        continue;
      }
      if (contactHash(contact) === row.contact_sync.src) {
        counts.unchanged++;
        continue;
      }
      const photoChanged = photoHash(contact.photoUrl) !== (row.contact_sync.photo ?? "");
      actions.push({ kind: "update", row, contact, date: updatedDate(contact, row.date, yearKnown(row)), photoChanged });
      counts.updated++;
      continue;
    }

    if (tombstones.has(contact.resource)) {
      counts.detached++;
      continue;
    }

    const match = free.findIndex((r) => {
      const existing: ExistingBirthday = { name: r.name, date: String(r.date).slice(0, 10), yearKnown: yearKnown(r) };
      return sameBirthday(contact.birthday, existing);
    });
    if (match >= 0) {
      actions.push({ kind: "adopt", row: free[match], contact });
      free.splice(match, 1);
      counts.adopted++;
      continue;
    }

    actions.push({ kind: "create", contact });
    counts.added++;
  }
  return { actions, counts };
}
