import { google } from "googleapis";
import { createAdminClient } from "@/lib/db/server";
import { getGoogleOAuth2Client } from "@/lib/google-calendar-auth";
import { familyDateKey, familyTimeZone } from "@/lib/family-time";
import { keepLinkedBirthdayPhoto, removeKeptBirthdayPhotos, BIRTHDAY_BUCKET, type PhotoOutcome } from "@/lib/birthday-photo";
import { IMPORT_NOTIFY_DAYS, mapLimited } from "@/lib/birthday-import";
import { hitLimit } from "@/lib/rate-limit";
import {
  type GoogleContactsSettings,
  contactFromPerson,
  contactHash,
  hasContactsScope,
  photoHash,
  planContactsSync,
  readContactsSettings,
  readContactsState,
  rowHash,
  syncDate,
  type GoogleContactsState,
  type PeoplePerson,
  type SyncContact,
  type SyncCounts,
  type SyncRow,
} from "@/lib/google-contacts";

/**
 * One family's run of the Google Contacts birthday sync (#625): read the
 * label's contacts through the People API, decide (lib/google-contacts.ts
 * planContactsSync), keep photos, write rows, record how it went in
 * settings `google_contacts_state`.
 *
 * Read only: the connection asks for contacts.readonly and nothing here
 * writes to Google. A family whose connection was made without that scope
 * (every connection made before this) is never sent to the People API; its
 * state says `needs_scope`, and Settings asks it to connect once more.
 */

export const CONTACTS_KEY = "google_contacts";
export const CONTACTS_STATE_KEY = "google_contacts_state";
/** Contacts read per run: a label is a family's few dozen, not an address book. */
export const MAX_SYNC_CONTACTS = 2000;
const PHOTO_CONCURRENCY = 4;

export interface ContactGroup {
  resourceName: string;
  name: string;
  memberCount: number;
}

/** What the sync needs from the People API. The real one is googlePeopleClient; the tests pass a stub. */
export interface PeopleClient {
  groups(): Promise<ContactGroup[]>;
  /** The label's members, or null when the label no longer exists. */
  members(group: string, max: number): Promise<string[] | null>;
  people(resourceNames: string[]): Promise<PeoplePerson[]>;
}

const status = (e: unknown): number | undefined => {
  const err = e as { code?: unknown; status?: unknown; response?: { status?: number } };
  const n = Number(err?.response?.status ?? err?.status ?? err?.code);
  return Number.isFinite(n) ? n : undefined;
};

export function googlePeopleClient(auth: InstanceType<typeof google.auth.OAuth2>): PeopleClient {
  const api = google.people({ version: "v1", auth });
  return {
    async groups() {
      const out: ContactGroup[] = [];
      let pageToken: string | undefined;
      do {
        const { data } = await api.contactGroups.list({ pageSize: 1000, groupFields: "name,groupType,memberCount", pageToken });
        for (const g of data.contactGroups ?? []) {
          if (!g.resourceName) continue;
          // The family's own labels, and "My contacts" and "Starred" from Google's.
          const system = g.groupType === "SYSTEM_CONTACT_GROUP";
          if (system && !/^contactGroups\/(myContacts|starred)$/.test(g.resourceName)) continue;
          out.push({ resourceName: g.resourceName, name: g.formattedName || g.name || g.resourceName, memberCount: g.memberCount ?? 0 });
        }
        pageToken = data.nextPageToken ?? undefined;
      } while (pageToken);
      return out;
    },
    async members(group, max) {
      try {
        const { data } = await api.contactGroups.get({ resourceName: group, maxMembers: max });
        return data.memberResourceNames ?? [];
      } catch (e) {
        if (status(e) === 404) return null;
        throw e;
      }
    },
    async people(resourceNames) {
      const out: PeoplePerson[] = [];
      for (let at = 0; at < resourceNames.length; at += 200) {
        const { data } = await api.people.getBatchGet({
          resourceNames: resourceNames.slice(at, at + 200),
          personFields: "names,birthdays,photos",
        });
        for (const r of data.responses ?? []) if (r.person) out.push(r.person as PeoplePerson);
      }
      return out;
    },
  };
}

/** The family's People API client over its Google connection, or null when the connection can't be used. */
export async function connectPeople(familyId: string): Promise<PeopleClient | null> {
  const connection = await getGoogleOAuth2Client(familyId);
  return connection ? googlePeopleClient(connection.oauth2Client) : null;
}

/** Why a People API call failed, in the state's words. */
export function contactsErrorKind(e: unknown): GoogleContactsState["error"] {
  const code = status(e);
  const text = `${(e as { message?: string })?.message ?? ""} ${JSON.stringify((e as { response?: { data?: unknown } })?.response?.data ?? "")}`;
  if (code === 401 || /invalid_grant/.test(text)) return "needs_reauth";
  // Only a missing scope; a 403 for "People API not enabled in the project" is
  // not something connecting again would fix.
  if (code === 403 && /ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient authentication scopes/i.test(text)) return "needs_scope";
  // The People API switched off in the OAuth client's Cloud project: only the
  // operator can fix that there, so Settings says where instead of "failed".
  if (code === 403 && /SERVICE_DISABLED|has not been used in project|is disabled/i.test(text)) return "api_disabled";
  return "failed";
}

export type ContactsSyncOutcome =
  | { status: "off" }
  | { status: "needs_scope" | "needs_reauth" | "group_missing" | "api_disabled" | "failed" }
  | { status: "synced"; counts: SyncCounts; photos: { kept: number; placeholder: number; failed: number } };

export interface ContactsSyncDeps {
  db?: any;
  connect?: (familyId: string) => Promise<PeopleClient | null>;
  keepLinked?: typeof keepLinkedBirthdayPhoto;
  removePhotos?: (urls: string[]) => Promise<void>;
  /** The family's `YYYY-MM-DD`. */
  today?: string;
  now?: Date;
}

async function readSettings(db: any, familyId: string): Promise<Record<string, unknown>> {
  const { data, error } = await db
    .from("settings")
    .select("key, value")
    .eq("family_id", familyId)
    .in("key", ["google_calendar", CONTACTS_KEY, CONTACTS_STATE_KEY]);
  if (error) throw error;
  return Object.fromEntries(((data ?? []) as { key: string; value: unknown }[]).map((r) => [r.key, r.value]));
}

async function writeState(db: any, familyId: string, state: GoogleContactsState): Promise<void> {
  const { error } = await db
    .from("settings")
    .upsert(
      { family_id: familyId, key: CONTACTS_STATE_KEY, value: state, updated_at: new Date().toISOString() },
      { onConflict: "family_id,key" },
    );
  if (error) throw error;
}

const kept = (url: string | null) => (url && url.includes(`/${BIRTHDAY_BUCKET}/`) ? [url] : []);

/** Runs the sync for one family. Never throws for Google's sake; a database error does throw. */
export async function syncFamilyContacts(familyId: string, deps: ContactsSyncDeps = {}): Promise<ContactsSyncOutcome> {
  const db = deps.db ?? createAdminClient();
  const settings = await readSettings(db, familyId);
  const choice = readContactsSettings(settings[CONTACTS_KEY]);
  if (!choice.enabled || !choice.group) return { status: "off" };

  const state = readContactsState(settings[CONTACTS_STATE_KEY]);
  const now = deps.now ?? new Date();
  const fail = async (error: NonNullable<GoogleContactsState["error"]>) => {
    await writeState(db, familyId, { ...state, error });
    return { status: error } as ContactsSyncOutcome;
  };

  // The gate: without the scope on record, the People API is not called at all.
  if (!hasContactsScope(settings.google_calendar)) return fail("needs_scope");

  let persons: PeoplePerson[];
  let total = 0;
  try {
    const people = await (deps.connect ?? connectPeople)(familyId);
    if (!people) return fail("needs_reauth");
    const members = await people.members(choice.group, MAX_SYNC_CONTACTS);
    if (members === null) return fail("group_missing");
    const personMembers = members.filter((m) => m.startsWith("people/")).slice(0, MAX_SYNC_CONTACTS);
    total = personMembers.length;
    persons = personMembers.length > 0 ? await people.people(personMembers) : [];
  } catch (e) {
    const kind = contactsErrorKind(e) ?? "failed";
    console.warn(`[google-contacts] family ${familyId}: ${kind}: ${(e as { message?: string })?.message ?? String(e)}`);
    return fail(kind);
  }

  const today = deps.today ?? familyDateKey(now, await familyTimeZone(familyId));
  const contacts = persons.map((p) => contactFromPerson(p, today)).filter((c): c is SyncContact => c !== null);

  const { data: rowData, error: rowError } = await db
    .from("birthdays")
    .select("id, name, date, image_url, year_known, deleted_at, contact_source, contact_sync")
    .eq("family_id", familyId);
  if (rowError) throw rowError;
  const rows = (rowData ?? []) as SyncRow[];
  const { data: tombData, error: tombError } = await db
    .from("birthday_contact_tombstones")
    .select("contact_source")
    .eq("family_id", familyId);
  if (tombError) throw tombError;
  const tombstones = new Set(((tombData ?? []) as { contact_source: string }[]).map((t) => t.contact_source));

  const plan = planContactsSync(contacts, rows, tombstones, today, total);

  // Photos first, a few at a time; any that can't be had is just no photo.
  const keep = deps.keepLinked ?? keepLinkedBirthdayPhoto;
  const photoCounts = { kept: 0, placeholder: 0, failed: 0 };
  const wantsPhoto = (a: (typeof plan.actions)[number]): string | null => {
    if (a.kind === "create") return a.contact.photoUrl;
    if (a.kind === "update" && a.photoChanged) return a.contact.photoUrl;
    if (a.kind === "adopt" && !a.row.image_url) return a.contact.photoUrl;
    return null;
  };
  const photos = await mapLimited(plan.actions, PHOTO_CONCURRENCY, async (a): Promise<PhotoOutcome | null> => {
    const url = wantsPhoto(a);
    if (!url) return null;
    const outcome = await keep(url, familyId);
    if (outcome.url !== null) photoCounts.kept++;
    else photoCounts[outcome.reason]++;
    return outcome;
  });

  const orphaned: string[] = [];
  // A photo that failed to download (not a placeholder) is tried again next
  // run: the row keeps what it had, and `src` is left so the contact reads as
  // changed. A placeholder or no photo at all is "no photo".
  const RETRY = "retry";
  for (let i = 0; i < plan.actions.length; i++) {
    const a = plan.actions[i];
    const outcome = photos[i];
    const failed = outcome !== null && outcome.url === null && outcome.reason === "failed";
    const keptUrl = outcome?.url ?? null;
    if (a.kind === "detach") {
      const { error } = await db.from("birthdays").update({ contact_sync: null }).eq("id", a.id).eq("family_id", familyId);
      if (error) throw error;
    } else if (a.kind === "create") {
      const row = { name: a.contact.birthday.name, date: syncDate(a.contact.birthday), image_url: keptUrl };
      const { error } = await db.from("birthdays").insert({
        family_id: familyId,
        ...row,
        notify_days_before: IMPORT_NOTIFY_DAYS,
        person_id: null,
        contact_source: a.contact.resource,
        contact_sync: {
          row: rowHash(row),
          src: failed ? RETRY : contactHash(a.contact),
          photo: failed ? "" : photoHash(a.contact.photoUrl),
        },
      });
      if (error) {
        orphaned.push(...kept(keptUrl));
        // Another run added it a moment ago (the unique index): nothing to do.
        if ((error as { code?: string }).code === "23505") continue;
        throw error;
      }
    } else if (a.kind === "update" || a.kind === "adopt") {
      const r = a.row;
      const readDate = String(r.date).slice(0, 10);
      let image = r.image_url;
      if (a.kind === "update" && a.photoChanged && !failed) image = keptUrl;
      if (a.kind === "adopt" && keptUrl) image = keptUrl;
      const next = {
        name: a.kind === "update" ? a.contact.birthday.name : r.name,
        date: a.kind === "update" ? a.date : readDate,
        image_url: image,
      };
      // A failed download leaves the photo hash where it was, so the next run tries again.
      const photoState = failed ? (r.contact_sync?.photo ?? "") : photoHash(a.contact.photoUrl);
      let q = db
        .from("birthdays")
        .update({
          ...next,
          contact_source: a.contact.resource,
          contact_sync: { row: rowHash(next), src: failed ? RETRY : contactHash(a.contact), photo: photoState },
        })
        .eq("id", r.id)
        .eq("family_id", familyId)
        .is("deleted_at", null)
        // Only while the row is exactly as read: an edit made since (the
        // photos took a while) wins, and the next run detaches the row.
        .eq("name", r.name)
        .eq("date", readDate);
      q = r.image_url === null ? q.is("image_url", null) : q.eq("image_url", r.image_url);
      q = a.kind === "update" ? q.eq("contact_sync->>row", r.contact_sync?.row ?? "") : q.is("contact_source", null);
      const { data: changed, error } = await q.select("id");
      if (error) throw error;
      if (!changed || changed.length === 0) {
        if (keptUrl !== r.image_url) orphaned.push(...kept(keptUrl));
      } else if (r.image_url && r.image_url !== next.image_url) {
        orphaned.push(...kept(r.image_url));
      }
    }
  }
  if (orphaned.length > 0) await (deps.removePhotos ?? removeKeptBirthdayPhotos)(orphaned).catch(() => {});

  await writeState(db, familyId, { last_sync: now.toISOString(), error: null, counts: plan.counts });
  return { status: "synced", counts: plan.counts, photos: photoCounts };
}

/** The families with the sync switched on and a label picked. */
export async function contactsSyncFamilies(db: any = createAdminClient()): Promise<string[]> {
  const { data, error } = await db.from("settings").select("family_id, value").eq("key", CONTACTS_KEY);
  if (error) throw error;
  return ((data ?? []) as { family_id: string; value: unknown }[])
    .filter((r) => {
      const s = readContactsSettings(r.value);
      return s.enabled && s.group !== null;
    })
    .map((r) => r.family_id);
}

/**
 * Runs the family asks for themselves ("Sync now", switching on, a new
 * label) share one budget, so no screen can drive the family's Google token
 * into the People API's quota. The hourly job is not counted.
 */
export const ON_DEMAND_SYNCS_PER_MINUTE = 6;
export function onDemandSyncLimited(familyId: string): boolean {
  return hitLimit(`google-contacts-sync:${familyId}`, ON_DEMAND_SYNCS_PER_MINUTE, 60_000).limited;
}

export interface ContactsChoiceDeps {
  db?: any;
  sync?: (familyId: string) => Promise<ContactsSyncOutcome>;
  limited?: (familyId: string) => boolean;
}

/**
 * PUT /api/google/contacts without the HTTP: saves the family's choice, and
 * runs the sync at once only when it was just switched on or pointed at
 * another label — and only within the on-demand budget. Saving the same
 * choice again runs nothing; a throttled one is saved and left to the
 * hourly job.
 */
export async function saveContactsChoice(
  familyId: string,
  choice: GoogleContactsSettings,
  deps: ContactsChoiceDeps = {},
): Promise<{ outcome: ContactsSyncOutcome | null; throttled: boolean }> {
  const db = deps.db ?? createAdminClient();
  const { data: prevRow, error: readError } = await db
    .from("settings")
    .select("value")
    .eq("family_id", familyId)
    .eq("key", CONTACTS_KEY)
    .maybeSingle();
  if (readError) throw readError;
  const previous = readContactsSettings(prevRow?.value);

  const { error } = await db
    .from("settings")
    .upsert(
      { family_id: familyId, key: CONTACTS_KEY, value: choice, updated_at: new Date().toISOString() },
      { onConflict: "family_id,key" },
    );
  if (error) throw error;

  const changed = choice.enabled && (!previous.enabled || previous.group !== choice.group);
  if (!changed) return { outcome: null, throttled: false };
  if ((deps.limited ?? onDemandSyncLimited)(familyId)) return { outcome: null, throttled: true };
  return { outcome: await (deps.sync ?? syncFamilyContacts)(familyId), throttled: false };
}
