import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  CONTACTS_SCOPE,
  contactFromPerson,
  contactHash,
  hasContactsScope,
  largerPhoto,
  planContactsSync,
  rowHash,
  photoHash,
  type PeoplePerson,
  type SyncContact,
  type SyncRow,
} from "../src/lib/google-contacts";
import { syncFamilyContacts, contactsErrorKind, saveContactsChoice, ON_DEMAND_SYNCS_PER_MINUTE, type PeopleClient } from "../src/lib/google-contacts-sync";
import { JOBS } from "../src/lib/schedule/jobs";

/**
 * Birthdays from Google Contacts (#625). Against a stub of the People API:
 * nothing here, nor anywhere in CI, has talked to the real one.
 */

const TODAY = "2026-12-01";
const FAMILY = "0f0f0f0f-0000-4000-8000-0000000c0625";

const person = (id: string, name: string, date: { year?: number; month: number; day: number } | null, photo?: string, defaultPhoto = false): PeoplePerson => ({
  resourceName: `people/${id}`,
  names: [{ displayName: name, metadata: { primary: true } }],
  birthdays: date ? [{ date, metadata: { primary: true } }] : [],
  photos: photo ? [{ url: photo, default: defaultPhoto, metadata: { primary: true } }] : [],
});

test.describe("a People API person", () => {
  test("becomes a birthday: name, date, the year only when Google has a real one", () => {
    expect(contactFromPerson(person("c1", "Mia Weber", { year: 2015, month: 3, day: 5 }), TODAY)?.birthday).toEqual({ name: "Mia Weber", month: 3, day: 5, year: 2015 });
    // No year, or Google's 0 for "no year".
    expect(contactFromPerson(person("c2", "Oma", { month: 2, day: 29 }), TODAY)?.birthday.year).toBeNull();
    expect(contactFromPerson(person("c3", "Opa", { year: 0, month: 7, day: 1 }), TODAY)?.birthday.year).toBeNull();
    // A year that can't be a birth year is dropped, the day kept.
    expect(contactFromPerson(person("c4", "Future", { year: 2027, month: 1, day: 1 }), TODAY)?.birthday).toEqual({ name: "Future", month: 1, day: 1, year: null });
    expect(contactFromPerson(person("c5", "Later", { year: 2026, month: 12, day: 24 }), TODAY)?.birthday.year).toBeNull();
    expect(contactFromPerson(person("c6", "Old", { year: 1601, month: 1, day: 1 }), TODAY)?.birthday.year).toBeNull();
  });

  test("without a name, a birthday or a real date, it is not one", () => {
    expect(contactFromPerson(person("c1", "  ", { month: 3, day: 5 }), TODAY)).toBeNull();
    expect(contactFromPerson(person("c1", "Mia", null), TODAY)).toBeNull();
    expect(contactFromPerson(person("c1", "Mia", { year: 2015, month: 2, day: 30 }), TODAY)).toBeNull();
    expect(contactFromPerson({ ...person("c1", "Mia", { month: 3, day: 5 }), resourceName: "otherContacts/c1" }, TODAY)).toBeNull();
  });

  test("the primary birthday wins over another one", () => {
    const p: PeoplePerson = {
      resourceName: "people/c9",
      names: [{ displayName: "Ida" }],
      birthdays: [{ date: { year: 2010, month: 1, day: 1 } }, { date: { year: 2011, month: 6, day: 2 }, metadata: { primary: true } }],
    };
    expect(contactFromPerson(p, TODAY)?.birthday).toEqual({ name: "Ida", month: 6, day: 2, year: 2011 });
  });

  test("Google's generated letter picture is not a photo; a real one is asked for at 512 px", () => {
    expect(contactFromPerson(person("c1", "Mia", { month: 3, day: 5 }, "https://lh3.googleusercontent.com/cm/ABC=s100", true), TODAY)?.photoUrl).toBeNull();
    expect(contactFromPerson(person("c1", "Mia", { month: 3, day: 5 }, "https://lh3.googleusercontent.com/a/XYZ=s100", false), TODAY)?.photoUrl)
      .toBe("https://lh3.googleusercontent.com/a/XYZ=s512");
    expect(contactFromPerson(person("c1", "Mia", { month: 3, day: 5 }, "http://example.org/x.jpg"), TODAY)?.photoUrl).toBeNull();
    expect(largerPhoto("https://lh3.googleusercontent.com/a/XYZ=s100-c")).toBe("https://lh3.googleusercontent.com/a/XYZ=s512-c");
    expect(largerPhoto("https://example.org/p.jpg")).toBe("https://example.org/p.jpg");
  });
});

test("the contacts scope is on record only when Google granted it", () => {
  expect(hasContactsScope(null)).toBe(false);
  expect(hasContactsScope({ access_token: "x" })).toBe(false); // every connection made before #625
  expect(hasContactsScope({ scopes: ["https://www.googleapis.com/auth/calendar"] })).toBe(false);
  expect(hasContactsScope({ scopes: ["https://www.googleapis.com/auth/calendar", CONTACTS_SCOPE] })).toBe(true);
});

// ---------------------------------------------------------------- the plan

const contact = (id: string, name: string, month: number, day: number, year: number | null, photoUrl: string | null = null): SyncContact => ({
  resource: `people/${id}`,
  birthday: { name, month, day, year },
  photoUrl,
});

function syncedRow(c: SyncContact, over: Partial<SyncRow> = {}): SyncRow {
  const date = c.birthday.year === null
    ? `2400-${String(c.birthday.month).padStart(2, "0")}-${String(c.birthday.day).padStart(2, "0")}`
    : `${c.birthday.year}-${String(c.birthday.month).padStart(2, "0")}-${String(c.birthday.day).padStart(2, "0")}`;
  const base = { id: `row-${c.resource}`, name: c.birthday.name, date, image_url: null as string | null };
  return {
    ...base,
    year_known: c.birthday.year !== null,
    deleted_at: null,
    contact_source: c.resource,
    contact_sync: { row: rowHash(base), src: contactHash(c), photo: photoHash(c.photoUrl) },
    ...over,
  };
}

test.describe("one run, decided", () => {
  const mia = contact("c1", "Mia Weber", 3, 5, 2015);

  test("a new contact is added; the same contact again is unchanged", () => {
    expect(planContactsSync([mia], [], new Set(), TODAY).actions).toEqual([{ kind: "create", contact: mia }]);
    const plan = planContactsSync([mia], [syncedRow(mia)], new Set(), TODAY);
    expect(plan.actions).toEqual([]);
    expect(plan.counts.unchanged).toBe(1);
  });

  test("a change in Google is followed", () => {
    const row = syncedRow(mia);
    const renamed = { ...mia, birthday: { ...mia.birthday, name: "Mia Lind" } };
    const [a] = planContactsSync([renamed], [row], new Set(), TODAY).actions;
    expect(a).toMatchObject({ kind: "update", date: "2015-03-05", photoChanged: false });
    const withPhoto = { ...mia, photoUrl: "https://lh3.googleusercontent.com/a/new=s512" };
    expect(planContactsSync([withPhoto], [row], new Set(), TODAY).actions[0]).toMatchObject({ kind: "update", photoChanged: true });
  });

  test("a birthday edited here is detached, and a detached one is left alone", () => {
    const edited = syncedRow(mia, { name: "Mia (school)" });
    expect(planContactsSync([mia], [edited], new Set(), TODAY).actions).toEqual([{ kind: "detach", id: edited.id }]);
    const photoChanged = syncedRow(mia, { image_url: "/storage/v1/object/public/birthday-images/x.webp" });
    expect(planContactsSync([mia], [photoChanged], new Set(), TODAY).actions).toEqual([{ kind: "detach", id: photoChanged.id }]);
    const detached = syncedRow(mia, { name: "Mia (school)", contact_sync: null });
    const renamed = { ...mia, birthday: { ...mia.birthday, name: "Mia Lind" } };
    const plan = planContactsSync([renamed], [detached], new Set(), TODAY);
    expect(plan.actions).toEqual([]);
    expect(plan.counts.detached).toBe(1);
  });

  test("a birthday deleted here is left alone in the bin, and not brought back once its tombstone is there", () => {
    const binned = syncedRow(mia, { deleted_at: "2026-11-30T10:00:00Z" });
    const renamed = { ...mia, birthday: { ...mia.birthday, name: "Mia Lind" } };
    expect(planContactsSync([renamed], [binned], new Set(), TODAY).actions).toEqual([]);
    expect(planContactsSync([mia], [], new Set([mia.resource]), TODAY).actions).toEqual([]);
    // Without the tombstone it would be added again: the tombstone is what keeps it away.
    expect(planContactsSync([mia], [], new Set(), TODAY).actions).toEqual([{ kind: "create", contact: mia }]);
  });

  test("a birthday already in the list (typed in, or from a file import) is adopted, not added twice", () => {
    const imported: SyncRow = { id: "r1", name: "mia weber", date: "2400-03-05", image_url: null, year_known: false, deleted_at: null, contact_source: null, contact_sync: null };
    const plan = planContactsSync([mia], [imported], new Set(), TODAY);
    expect(plan.actions).toEqual([{ kind: "adopt", row: imported, contact: mia }]);
    // A binned one is not adopted, nor one on another day.
    expect(planContactsSync([mia], [{ ...imported, deleted_at: "2026-11-01T00:00:00Z" }], new Set(), TODAY).actions[0].kind).toBe("create");
    expect(planContactsSync([mia], [{ ...imported, date: "2400-03-06" }], new Set(), TODAY).actions[0].kind).toBe("create");
  });

  test("a year the row knows is kept when Google has none", () => {
    const yearless = contact("c1", "Mia Weber", 3, 5, null);
    const row = syncedRow(mia); // with 2015
    const renamed = { ...yearless, birthday: { ...yearless.birthday, name: "Mia W." } };
    expect(planContactsSync([renamed], [row], new Set(), TODAY).actions[0]).toMatchObject({ kind: "update", date: "2015-03-05" });
  });

  test("a contact listed twice counts once", () => {
    expect(planContactsSync([mia, mia], [], new Set(), TODAY).actions).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- the run

/** A small in-memory PostgREST: the calls syncFamilyContacts makes, and the filters it uses. */
function fakeDb(initial: { settings: { key: string; value: unknown }[]; birthdays: Record<string, unknown>[] }, family = FAMILY) {
  const tables: Record<string, Record<string, unknown>[]> = {
    settings: initial.settings.map((s) => ({ family_id: family, ...s })),
    birthdays: initial.birthdays.map((b) => ({ family_id: family, ...b })),
    birthday_contact_tombstones: [],
  };
  const writes: { table: string; op: string; values: unknown }[] = [];
  let ids = 0;
  const get = (row: Record<string, unknown>, col: string) => {
    const m = /^(\w+)->>(\w+)$/.exec(col);
    if (m) return (row[m[1]] as Record<string, unknown> | null)?.[m[2]] ?? null;
    return row[col];
  };
  function from(table: string) {
    const filters: ((r: Record<string, unknown>) => boolean)[] = [];
    let op: { kind: "select" } | { kind: "update"; values: Record<string, unknown> } | { kind: "insert"; values: Record<string, unknown> } | { kind: "upsert"; values: Record<string, unknown> } = { kind: "select" };
    const run = () => {
      const rows = tables[table];
      if (op.kind === "insert") {
        const v = op.values;
        if (table === "birthdays" && v.contact_source && rows.some((r) => r.family_id === v.family_id && r.contact_source === v.contact_source)) {
          return { data: null, error: { code: "23505", message: "duplicate" } };
        }
        const row = { id: `new-${++ids}`, deleted_at: null, year_known: !String(v.date).startsWith("2400"), ...v };
        rows.push(row);
        writes.push({ table, op: "insert", values: v });
        return { data: [row], error: null };
      }
      if (op.kind === "upsert") {
        const v = op.values;
        const at = rows.findIndex((r) => r.family_id === v.family_id && r.key === v.key);
        if (at >= 0) rows[at] = { ...rows[at], ...v };
        else rows.push(v);
        writes.push({ table, op: "upsert", values: v });
        return { data: [v], error: null };
      }
      const hit = rows.filter((r) => filters.every((f) => f(r)));
      if (op.kind === "update") {
        for (const r of hit) Object.assign(r, op.values);
        writes.push({ table, op: "update", values: op.values });
      }
      return { data: hit.map((r) => ({ ...r })), error: null };
    };
    const chain: any = {
      select: () => chain,
      eq: (c: string, v: unknown) => (filters.push((r) => get(r, c) === v), chain),
      is: (c: string, v: unknown) => (filters.push((r) => (get(r, c) ?? null) === v), chain),
      in: (c: string, v: unknown[]) => (filters.push((r) => v.includes(get(r, c))), chain),
      update: (values: Record<string, unknown>) => ((op = { kind: "update", values }), chain),
      insert: (values: Record<string, unknown>) => ((op = { kind: "insert", values }), chain),
      upsert: (values: Record<string, unknown>) => ((op = { kind: "upsert", values }), chain),
      maybeSingle: async () => {
        const { data, error } = run() as { data: unknown[] | null; error: unknown };
        return { data: data?.[0] ?? null, error };
      },
      then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
        try {
          resolve(run());
        } catch (e) {
          reject(e);
        }
      },
    };
    return chain;
  }
  return { from, tables, writes };
}

function stubPeople(persons: PeoplePerson[], opts: { missingGroup?: boolean; fail?: unknown } = {}) {
  const calls: string[] = [];
  const client: PeopleClient = {
    async groups() {
      calls.push("groups");
      return [{ resourceName: "contactGroups/family", name: "Family", memberCount: persons.length }];
    },
    async members(group) {
      calls.push(`members:${group}`);
      if (opts.fail) throw opts.fail;
      return opts.missingGroup ? null : persons.map((p) => p.resourceName!);
    },
    async people(names) {
      calls.push(`people:${names.length}`);
      return persons.filter((p) => names.includes(p.resourceName!));
    },
  };
  return { client, calls };
}

const granted = { key: "google_calendar", value: { email: "x@example.org", scopes: ["https://www.googleapis.com/auth/calendar", CONTACTS_SCOPE] } };
const chosen = { key: "google_contacts", value: { enabled: true, group: "contactGroups/family", group_name: "Family" } };
const state = (db: ReturnType<typeof fakeDb>) => db.tables.settings.find((s) => s.key === "google_contacts_state")?.value as Record<string, any>;

test.describe("a family's run, against a People API stub", () => {
  test("a family whose connection lacks the contacts scope never reaches the People API", async () => {
    for (const calendar of [
      { key: "google_calendar", value: { email: "x@example.org", access_token: "[stored]" } }, // connected before #625
      { key: "google_calendar", value: { email: "x@example.org", scopes: ["https://www.googleapis.com/auth/calendar"] } },
    ]) {
      const db = fakeDb({ settings: [calendar, chosen], birthdays: [] });
      let connected = 0;
      const { client, calls } = stubPeople([person("c1", "Mia", { month: 3, day: 5 })]);
      const outcome = await syncFamilyContacts(FAMILY, {
        db,
        today: TODAY,
        connect: async () => (connected++, client),
        keepLinked: async () => {
          throw new Error("no photo should be fetched");
        },
      });
      expect(outcome).toEqual({ status: "needs_scope" });
      expect(connected).toBe(0);
      expect(calls).toEqual([]);
      expect(state(db).error).toBe("needs_scope");
      expect(db.tables.birthdays).toHaveLength(0);
    }
  });

  test("switched off, or without a label, nothing runs and nothing is written", async () => {
    for (const choice of [{ ...chosen, value: { ...chosen.value, enabled: false } }, { ...chosen, value: { enabled: true, group: null } }]) {
      const db = fakeDb({ settings: [granted, choice], birthdays: [] });
      let connected = 0;
      expect(await syncFamilyContacts(FAMILY, { db, today: TODAY, connect: async () => (connected++, null) })).toEqual({ status: "off" });
      expect(connected).toBe(0);
      expect(db.writes).toEqual([]);
    }
  });

  test("adds, then follows Google, never brings back what was edited or deleted here", async () => {
    const mia = person("c1", "Mia Weber", { year: 2015, month: 3, day: 5 }, "https://lh3.googleusercontent.com/a/mia=s100");
    const paul = person("c2", "Paul Weber", { month: 12, day: 9 });
    const ida = person("c3", "Ida Weber", { year: 2019, month: 2, day: 28 }, "https://lh3.googleusercontent.com/cm/I=s100", true);
    const nobody = person("c4", "No Birthday", null);
    const db = fakeDb({ settings: [granted, chosen], birthdays: [] });
    const fetched: string[] = [];
    const removed: string[] = [];
    let people = stubPeople([mia, paul, ida, nobody]);
    const deps = () => ({
      db,
      today: TODAY,
      connect: async () => people.client,
      keepLinked: async (url: string) => (fetched.push(url), { url: `/storage/v1/object/public/birthday-images/${FAMILY}/${fetched.length}.webp` }),
      removePhotos: async (urls: string[]) => void removed.push(...urls),
    });

    // 1. First run: three added, the one without a birthday counted, one photo fetched (Ida's is Google's letter).
    const first = await syncFamilyContacts(FAMILY, deps());
    expect(first).toMatchObject({ status: "synced", counts: { contacts: 4, added: 3, noBirthday: 1 }, photos: { kept: 1 } });
    expect(fetched).toEqual(["https://lh3.googleusercontent.com/a/mia=s512"]);
    const rows = () => Object.fromEntries(db.tables.birthdays.map((r) => [r.contact_source as string, r]));
    expect(rows()["people/c1"]).toMatchObject({ name: "Mia Weber", date: "2015-03-05", image_url: `/storage/v1/object/public/birthday-images/${FAMILY}/1.webp`, notify_days_before: 7 });
    expect(rows()["people/c2"]).toMatchObject({ name: "Paul Weber", date: "2400-12-09", image_url: null });
    expect(state(db)).toMatchObject({ error: null });

    // 2. Nothing changed: nothing written but the state.
    const before = db.writes.length;
    expect(await syncFamilyContacts(FAMILY, deps())).toMatchObject({ counts: { unchanged: 3, added: 0, updated: 0 } });
    expect(db.writes.slice(before).map((w) => w.table)).toEqual(["settings"]);

    // 3. Google renames Paul and gives Mia a new photo: both followed, Mia's old photo removed.
    people = stubPeople([{ ...mia, photos: [{ url: "https://lh3.googleusercontent.com/a/mia2=s100" }] }, person("c2", "Paul W.", { month: 12, day: 9 }), ida]);
    expect(await syncFamilyContacts(FAMILY, deps())).toMatchObject({ counts: { updated: 2 } });
    expect(rows()["people/c2"].name).toBe("Paul W.");
    expect(rows()["people/c1"].image_url).toBe(`/storage/v1/object/public/birthday-images/${FAMILY}/2.webp`);
    expect(removed).toEqual([`/storage/v1/object/public/birthday-images/${FAMILY}/1.webp`]);

    // 4. The family edits Paul here and deletes Ida; Google changes both again.
    rows()["people/c2"].name = "Paul (Patenonkel)";
    rows()["people/c3"].deleted_at = "2026-12-01T09:00:00Z";
    people = stubPeople([mia, person("c2", "Paul Weber-Lind", { month: 12, day: 9 }), person("c3", "Ida Lind", { year: 2019, month: 2, day: 28 })]);
    await syncFamilyContacts(FAMILY, deps());
    expect(rows()["people/c2"]).toMatchObject({ name: "Paul (Patenonkel)", contact_sync: null });
    expect(rows()["people/c3"]).toMatchObject({ name: "Ida Weber" });

    // 5. The recycle bin is emptied: Ida's row is gone for good, and the
    //    database trigger leaves her tombstone (birthday-contact-source-db.spec.ts).
    //    The next runs still don't bring her back.
    db.tables.birthdays.splice(db.tables.birthdays.findIndex((r) => r.contact_source === "people/c3"), 1);
    db.tables.birthday_contact_tombstones.push({ family_id: FAMILY, contact_source: "people/c3" });
    const count = db.tables.birthdays.length;
    await syncFamilyContacts(FAMILY, deps());
    await syncFamilyContacts(FAMILY, deps());
    expect(db.tables.birthdays).toHaveLength(count);
    expect(rows()["people/c2"].name).toBe("Paul (Patenonkel)");
  });

  test("a birthday imported from a file before is adopted, not added twice", async () => {
    const db = fakeDb({
      settings: [granted, chosen],
      birthdays: [{ id: "r1", name: "Mia Weber", date: "2400-03-05", image_url: null, year_known: false, deleted_at: null, contact_source: null, contact_sync: null }],
    });
    const { client } = stubPeople([person("c1", "Mia Weber", { month: 3, day: 5 }, "https://lh3.googleusercontent.com/a/mia=s100")]);
    const outcome = await syncFamilyContacts(FAMILY, {
      db, today: TODAY, connect: async () => client,
      keepLinked: async () => ({ url: "/storage/v1/object/public/birthday-images/k.webp" }),
    });
    expect(outcome).toMatchObject({ counts: { adopted: 1, added: 0 } });
    expect(db.tables.birthdays).toHaveLength(1);
    expect(db.tables.birthdays[0]).toMatchObject({ contact_source: "people/c1", image_url: "/storage/v1/object/public/birthday-images/k.webp" });
  });

  test("an adopted birthday whose photo failed to download gets it on a later run", async () => {
    const db = fakeDb({
      settings: [granted, chosen],
      birthdays: [{ id: "r1", name: "Mia Weber", date: "2400-03-05", image_url: null, year_known: false, deleted_at: null, contact_source: null, contact_sync: null }],
    });
    const { client } = stubPeople([person("c1", "Mia Weber", { month: 3, day: 5 }, "https://lh3.googleusercontent.com/a/mia=s100")]);
    await syncFamilyContacts(FAMILY, { db, today: TODAY, connect: async () => client, keepLinked: async () => ({ url: null, reason: "failed" }) });
    expect(db.tables.birthdays[0]).toMatchObject({ contact_source: "people/c1", image_url: null });
    await syncFamilyContacts(FAMILY, { db, today: TODAY, connect: async () => client, keepLinked: async () => ({ url: "/storage/v1/object/public/birthday-images/k.webp" }) });
    expect(db.tables.birthdays[0].image_url).toBe("/storage/v1/object/public/birthday-images/k.webp");
  });

  test("an edit made while the run was busy wins over the run's update", async () => {
    const mia = person("c1", "Mia Weber", { year: 2015, month: 3, day: 5 });
    const db = fakeDb({ settings: [granted, chosen], birthdays: [] });
    let people = stubPeople([mia]);
    await syncFamilyContacts(FAMILY, { db, today: TODAY, connect: async () => people.client });
    // Google renames her; while the run downloads photos, the family renames her here.
    people = stubPeople([{ ...mia, names: [{ displayName: "Mia Lind" }], photos: [{ url: "https://lh3.googleusercontent.com/a/m=s100" }] }]);
    await syncFamilyContacts(FAMILY, {
      db, today: TODAY, connect: async () => people.client,
      keepLinked: async () => {
        db.tables.birthdays[0].name = "Mia (Patenkind)";
        return { url: "/storage/v1/object/public/birthday-images/m.webp" };
      },
      removePhotos: async () => {},
    });
    expect(db.tables.birthdays[0]).toMatchObject({ name: "Mia (Patenkind)", image_url: null });
    // And the next run detaches it.
    await syncFamilyContacts(FAMILY, { db, today: TODAY, connect: async () => people.client, keepLinked: async () => ({ url: null, reason: "failed" }) });
    expect(db.tables.birthdays[0]).toMatchObject({ name: "Mia (Patenkind)", contact_sync: null });
  });

  test("a photo that failed to download keeps what the row had, and is tried again next run", async () => {
    const mia = person("c1", "Mia", { month: 3, day: 5 }, "https://lh3.googleusercontent.com/a/one=s100");
    const db = fakeDb({ settings: [granted, chosen], birthdays: [] });
    const tries: string[] = [];
    const ok = async (url: string) => (tries.push(url), { url: `/storage/v1/object/public/birthday-images/${tries.length}.webp` });
    const fail = async (url: string) => (tries.push(url), { url: null, reason: "failed" as const });
    let people = stubPeople([mia]);
    await syncFamilyContacts(FAMILY, { db, today: TODAY, connect: async () => people.client, keepLinked: ok });
    expect(db.tables.birthdays[0].image_url).toBe("/storage/v1/object/public/birthday-images/1.webp");
    // A new photo in Google that can't be downloaded: the old one stays.
    people = stubPeople([{ ...mia, photos: [{ url: "https://lh3.googleusercontent.com/a/two=s100" }] }]);
    await syncFamilyContacts(FAMILY, { db, today: TODAY, connect: async () => people.client, keepLinked: fail, removePhotos: async () => {} });
    expect(db.tables.birthdays[0].image_url).toBe("/storage/v1/object/public/birthday-images/1.webp");
    // Next run tries again, and this time it works.
    await syncFamilyContacts(FAMILY, { db, today: TODAY, connect: async () => people.client, keepLinked: ok, removePhotos: async () => {} });
    expect(tries).toEqual(["https://lh3.googleusercontent.com/a/one=s512", "https://lh3.googleusercontent.com/a/two=s512", "https://lh3.googleusercontent.com/a/two=s512"]);
    expect(db.tables.birthdays[0].image_url).toBe("/storage/v1/object/public/birthday-images/3.webp");
    // And then it is settled: no more downloads.
    await syncFamilyContacts(FAMILY, { db, today: TODAY, connect: async () => people.client, keepLinked: ok });
    expect(tries).toHaveLength(3);
  });

  test("a photo that can't be had is no photo, and the birthday is still added", async () => {
    const db = fakeDb({ settings: [granted, chosen], birthdays: [] });
    const { client } = stubPeople([person("c1", "Mia", { month: 3, day: 5 }, "https://lh3.googleusercontent.com/a/x=s100")]);
    const outcome = await syncFamilyContacts(FAMILY, {
      db, today: TODAY, connect: async () => client,
      keepLinked: async () => ({ url: null, reason: "failed" }),
    });
    expect(outcome).toMatchObject({ status: "synced", counts: { added: 1 }, photos: { failed: 1 } });
    expect(db.tables.birthdays[0].image_url).toBeNull();
  });

  test("Google's refusals become a state Settings can explain", async () => {
    const cases: [unknown, string][] = [
      [{ code: 401, message: "Request had invalid authentication credentials." }, "needs_reauth"],
      [{ message: "invalid_grant" }, "needs_reauth"],
      [{ code: 403, message: "Request had insufficient authentication scopes." }, "needs_scope"],
      // What Google said on prod with the API off (2026-12-02): only the Cloud project can fix it.
      [{ code: 403, message: "People API has not been used in project 123 before or it is disabled.", response: { data: { error: { status: "PERMISSION_DENIED", details: [{ reason: "SERVICE_DISABLED" }] } } } }, "api_disabled"],
      [{ code: 403, message: "The caller does not have permission", response: { data: { error: { status: "PERMISSION_DENIED" } } } }, "failed"],
      [{ code: 500, message: "backend" }, "failed"],
    ];
    for (const [error, kind] of cases) {
      expect(contactsErrorKind(error)).toBe(kind);
      const db = fakeDb({ settings: [granted, chosen], birthdays: [] });
      const { client } = stubPeople([], { fail: error });
      expect(await syncFamilyContacts(FAMILY, { db, today: TODAY, connect: async () => client })).toEqual({ status: kind });
      expect(state(db).error).toBe(kind);
    }
    const db = fakeDb({ settings: [granted, chosen], birthdays: [] });
    expect(await syncFamilyContacts(FAMILY, { db, today: TODAY, connect: async () => stubPeople([], { missingGroup: true }).client })).toEqual({ status: "group_missing" });
    expect(await syncFamilyContacts(FAMILY, { db, today: TODAY, connect: async () => null })).toEqual({ status: "needs_reauth" });
  });
});

test.describe("saving the choice (PUT /api/google/contacts)", () => {
  const family = (n: number) => `0f0f0f0f-0000-4000-8000-00000000c6${String(n).padStart(2, "0")}`;
  const setup = (fam: string) => {
    const db = fakeDb({ settings: [granted, { ...chosen, value: { ...chosen.value, enabled: false } }], birthdays: [] }, fam);
    const people = stubPeople([person("c1", "Mia", { month: 3, day: 5 })]);
    const peopleCalls = () => people.calls.filter((c) => c.startsWith("members")).length;
    const sync = (f: string) => syncFamilyContacts(f, { db, today: TODAY, connect: async () => people.client });
    return { db, peopleCalls, sync };
  };
  const on = { enabled: true, group: "contactGroups/family", group_name: "Family" };
  const off = { ...on, enabled: false };

  test("saving 'on' again and again reaches the People API once", async () => {
    const fam = family(1);
    const { db, peopleCalls, sync } = setup(fam);
    for (let i = 0; i < 10; i++) await saveContactsChoice(fam, on, { db, sync });
    expect(peopleCalls()).toBe(1);
    expect(db.tables.settings.find((r) => r.key === "google_contacts")?.value).toEqual(on);
  });

  test("switching off and on in a loop stays within the on-demand budget; the choice is still saved", async () => {
    const fam = family(2);
    const { db, peopleCalls, sync } = setup(fam);
    let throttled = 0;
    for (let i = 0; i < 20; i++) {
      await saveContactsChoice(fam, off, { db, sync });
      if ((await saveContactsChoice(fam, on, { db, sync })).throttled) throttled++;
    }
    expect(peopleCalls()).toBe(ON_DEMAND_SYNCS_PER_MINUTE);
    expect(throttled).toBe(20 - ON_DEMAND_SYNCS_PER_MINUTE);
    expect(db.tables.settings.find((r) => r.key === "google_contacts")?.value).toEqual(on);
  });

  test("another label runs the sync; the route uses this and shares the budget with Sync now", async () => {
    const fam = family(3);
    const { db, peopleCalls, sync } = setup(fam);
    await saveContactsChoice(fam, on, { db, sync });
    await saveContactsChoice(fam, { ...on, group: "contactGroups/starred", group_name: "Starred" }, { db, sync });
    expect(peopleCalls()).toBe(2);
    const route = readFileSync("src/app/api/google/contacts/route.ts", "utf8");
    expect(route).toContain("await saveContactsChoice(familyId, choice)");
    expect(route).toContain("if (onDemandSyncLimited(familyId))");
    expect(route).not.toMatch(/choice\.enabled \? await syncFamilyContacts/);
  });
});

test.describe("wiring", () => {
  test("the contacts scope is asked for only when the family turns contacts on, and earlier grants are kept", () => {
    const src = readFileSync("src/app/api/google/auth/route.ts", "utf8");
    expect(src).toMatch(/searchParams\.get\("contacts"\) === "1" \? \[\.\.\.SCOPES, CONTACTS_SCOPE\] : SCOPES/);
    expect(src).toContain("include_granted_scopes: true");
    expect(src).not.toMatch(/const SCOPES = \[[^\]]*contacts/);
    expect(readFileSync("src/app/api/google/callback/route.ts", "utf8")).toMatch(/scopes: typeof tokens\.scope === "string" \? tokens\.scope\.split/);
  });

  test("the sync is read only: no write method of the People API is called", () => {
    const src = readFileSync("src/lib/google-contacts-sync.ts", "utf8");
    const calls = [...src.matchAll(/api\.(\w+)\.(\w+)\(/g)].map((m) => `${m[1]}.${m[2]}`);
    expect(calls.sort()).toEqual(["contactGroups.get", "contactGroups.list", "people.getBatchGet"]);
    expect(src).toContain('personFields: "names,birthdays,photos"');
  });

  test("it runs hourly on the scheduler, and the generic settings route can't write its keys", () => {
    expect(JOBS.find((j) => j.name === "google-contacts")).toMatchObject({ schedule: "@every 1h", route: "google-contacts", noOverlap: true });
    const settings = readFileSync("src/app/api/settings/route.ts", "utf8");
    expect(settings).toContain('[SETTINGS_KEYS.googleContacts]: "/api/google/contacts"');
    expect(settings).toContain('[SETTINGS_KEYS.googleContactsState]: "/api/google/contacts"');
  });
});
