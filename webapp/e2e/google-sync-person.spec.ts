import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { familyMembers, familyPersonIds, syncedEventPersonId } from "../src/lib/google-sync-person";
import type { PersonMappingRule } from "../src/lib/calendar-person-matcher";
import type { TaskDb } from "../src/lib/integration-tasks";
import { codeOnly } from "./source-helpers";

/**
 * Google sync reads an event's assignee from the private extended property
 * `person_id`, which anyone who can edit the Google calendar can set. It is
 * trusted only when it names one of the family's people outside the recycle
 * bin; anything else falls back exactly as an absent property does.
 */

const OURS = "11111111-1111-1111-1111-111111111111";
const THEIRS = "22222222-2222-2222-2222-222222222222";
const MIA = "aaaaaaaa-aaaa-aaaa-aaaa-000000000001";
const BINNED = "aaaaaaaa-aaaa-aaaa-aaaa-000000000002";
const DAD = "aaaaaaaa-aaaa-aaaa-aaaa-000000000003";
const OTHER_CHILD = "bbbbbbbb-bbbb-bbbb-bbbb-000000000001";

const RULES: PersonMappingRule[] = [{ id: "r1", person_id: DAD, match_type: "contains", pattern: "football", priority: 1 }];

function peopleDb() {
  const people = [
    // Stored out of order on purpose: familyMembers must sort, because the
    // name fallback breaks a tie by this order.
    { id: DAD, family_id: OURS, deleted_at: null, name: "Dad", created_at: "2026-02-01T00:00:00Z" },
    { id: MIA, family_id: OURS, deleted_at: null, name: "Mia", created_at: "2026-01-01T00:00:00Z" },
    { id: BINNED, family_id: OURS, deleted_at: "2026-09-30T10:00:00Z", name: "Binned" },
    { id: OTHER_CHILD, family_id: THEIRS, deleted_at: null, name: "Other" },
  ];
  return {
    from(table: string) {
      expect(table).toBe("people");
      const filters: Array<[string, unknown]> = [];
      const orders: string[] = [];
      const chain = {
        select: () => chain,
        eq: (c: string, v: unknown) => { filters.push([c, v]); return chain; },
        is: (c: string, v: unknown) => { filters.push([c, v]); return chain; },
        order: (c: string) => { orders.push(c); return chain; },
        then: <T>(resolve: (r: { data: unknown[]; error: null }) => T) => {
          const key = (p: unknown, c: string) => String((p as Record<string, unknown>)[c] ?? "");
          const data = people
            .filter((p) => filters.every(([c, v]) => ((p as Record<string, unknown>)[c] ?? null) === v))
            .sort((a, b) => {
              for (const c of orders) {
                const d = key(a, c).localeCompare(key(b, c));
                if (d !== 0) return d;
              }
              return 0;
            });
          return Promise.resolve(resolve({ data, error: null }));
        },
      };
      return chain;
    },
  } as unknown as TaskDb;
}

test.describe("the family's people", () => {
  test("only this family's, and not the binned", async () => {
    expect([...await familyPersonIds(peopleDb(), OURS)].sort()).toEqual([MIA, DAD].sort());
  });

  test("with their names, for the title fallback — same family, same bin rule", async () => {
    expect(await familyMembers(peopleDb(), OURS)).toEqual([
      { id: MIA, name: "Mia" },
      { id: DAD, name: "Dad" },
    ]);
  });
});

test.describe("who a synced Google event is for", () => {
  const base = { calendarPersonId: undefined, title: "Dentist", mappingRules: [] as PersonMappingRule[] };
  const people = new Set([MIA, DAD]);

  test("the property wins when it names one of the family's people", () => {
    expect(syncedEventPersonId({ ...base, fromGoogle: MIA, familyPeople: people, calendarPersonId: DAD })).toBe(MIA);
  });

  test("another family's person, a binned one or garbage is ignored, and the calendar's person used", () => {
    for (const fromGoogle of [OTHER_CHILD, BINNED, "not-a-uuid", "", 7, null, undefined]) {
      expect(syncedEventPersonId({ ...base, fromGoogle, familyPeople: people, calendarPersonId: DAD }), String(fromGoogle)).toBe(DAD);
    }
  });

  test("with no calendar person, an ignored property falls through to the mapping rules, then to nobody", () => {
    expect(syncedEventPersonId({ ...base, fromGoogle: OTHER_CHILD, familyPeople: people, title: "Football practice", mappingRules: RULES })).toBe(DAD);
    expect(syncedEventPersonId({ ...base, fromGoogle: OTHER_CHILD, familyPeople: people })).toBeUndefined();
  });

  test("last of all, a name in the title — after the property, the calendar and the rules", () => {
    const named = [
      { id: MIA, name: "Mia" },
      { id: DAD, name: "Dad" },
    ];
    // The name alone is enough when nothing earlier speaks.
    expect(syncedEventPersonId({ ...base, fromGoogle: undefined, familyPeople: people, title: "Mia eye appointment", people: named })).toBe(MIA);
    // Everything earlier still wins over it.
    expect(syncedEventPersonId({ ...base, fromGoogle: DAD, familyPeople: people, title: "Mia eye appointment", people: named })).toBe(DAD);
    expect(syncedEventPersonId({ ...base, fromGoogle: undefined, familyPeople: people, calendarPersonId: DAD, title: "Mia eye appointment", people: named })).toBe(DAD);
    expect(syncedEventPersonId({ ...base, fromGoogle: undefined, familyPeople: people, title: "Mia football", mappingRules: RULES, people: named })).toBe(DAD);
    // And without the people, a name in the title changes nothing.
    expect(syncedEventPersonId({ ...base, fromGoogle: undefined, familyPeople: people, title: "Mia eye appointment" })).toBeUndefined();
  });

  test("the Google sync uses it, with the family's people loaded for the family being synced", () => {
    // The cron and "Sync now" both run lib/google-calendar-sync.ts.
    const source = codeOnly(readFileSync(join(__dirname, "..", "src", "lib", "google-calendar-sync.ts"), "utf8"));
    expect(source).toContain("familyPersonIds(supabase, familyId)");
    expect(source).toContain("familyMembers(supabase, familyId)");
    expect(source).toContain("people: familyMembersList");
    expect(source).toContain("syncedEventPersonId({");
    expect(source).not.toMatch(/let personId = event\.extendedProperties/);
    for (const [file, family] of [[["google", "sync", "route.ts"], "familyId: family_id"], [["cron", "google-sync", "route.ts"], "familyId,"]] as const) {
      const route = codeOnly(readFileSync(join(__dirname, "..", "src", "app", "api", ...file), "utf8"));
      const call = route.slice(route.indexOf("syncGoogleCalendarEvents({"));
      expect(call.slice(0, call.indexOf("})")), file.join("/")).toContain(family);
    }
  });
});
