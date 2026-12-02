import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  matchPersonByName,
  matchPersonForEvent,
  type PersonMappingRule,
  type PersonNameCandidate,
} from "../src/lib/calendar-person-matcher";
import { codeOnly } from "./source-helpers";

/**
 * When no mapping rule matches a synced event, the title itself is the
 * last resort: most family calendars already say whose event it is
 * ("Emma eye contact follow up"), they just never had anything reading
 * the name. The fallback compares the title word by word against every
 * part of each person's stored name, so it can be wrong only in the
 * ways pinned below — never by a name hiding inside another word.
 */

const EMMA: PersonNameCandidate = { id: "emma", name: "Emma Gao" };
const MATTHEW: PersonNameCandidate = { id: "matthew", name: "Matthew Gao" };
const LISA: PersonNameCandidate = { id: "lisa", name: "Lisa Shan" };
const PEOPLE = [EMMA, MATTHEW, LISA];

test.describe("matching a title against the family's names", () => {
  test("a name in the title is the person, wherever in the title it sits", () => {
    expect(matchPersonByName("Emma eye contact follow up", PEOPLE)).toBe("emma");
    expect(matchPersonByName("Dentist for Emma", PEOPLE)).toBe("emma");
    expect(matchPersonByName("Emma's ortho appointment", PEOPLE)).toBe("emma");
  });

  test("case does not matter", () => {
    expect(matchPersonByName("emma ortho follow up", PEOPLE)).toBe("emma");
    expect(matchPersonByName("EMMA ART CLASS", PEOPLE)).toBe("emma");
  });

  test("any part of a stored name counts, family name included", () => {
    expect(matchPersonByName("Shan family recital", PEOPLE)).toBe("lisa");
    expect(matchPersonByName("Mary-Jane's recital", [{ id: "mj", name: "Mary-Jane Watson" }])).toBe("mj");
  });

  test("a title may write a name short — the everyday shortening of the stored name", () => {
    expect(matchPersonByName("Matt taekwondo", PEOPLE)).toBe("matthew");
    expect(matchPersonByName("Matt & Emma dental follow up", PEOPLE)).toBe("matthew");
  });

  test("a stored short name never fires inside a longer title word", () => {
    const shortMatt = [{ id: "matt", name: "Matt" }];
    expect(matchPersonByName("Matteson school fair", shortMatt)).toBeNull();
    // The asymmetry is deliberate: the shortening runs title → stored
    // name only, so this stays nobody's until a mapping rule says so.
    expect(matchPersonByName("Matthew dentist", shortMatt)).toBeNull();
    expect(matchPersonByName("Willow creek walk", [{ id: "will", name: "Will" }])).toBeNull();
    expect(matchPersonByName("Samantha's party", [{ id: "sam", name: "Sam" }])).toBeNull();
  });

  test("a name never fires inside another word", () => {
    expect(matchPersonByName("Gemma's recital", PEOPLE)).toBeNull();
    expect(matchPersonByName("Emmanuel church hall", PEOPLE)).toBeNull();
  });

  test("a shortening under three letters does not count", () => {
    expect(matchPersonByName("Al dentist", [{ id: "albert", name: "Albert" }])).toBeNull();
    expect(matchPersonByName("Al's recital", [{ id: "al", name: "Al" }])).toBe("al");
  });

  test("when a title names two people, the one named first wins", () => {
    expect(matchPersonByName("Emma & Matthew Dental Follow up", PEOPLE)).toBe("emma");
    expect(matchPersonByName("Matthew and Emma recital", PEOPLE)).toBe("matthew");
    // Same word, two people's family name: the list order decides, so
    // the answer is at least stable from one sync to the next.
    expect(matchPersonByName("Gao family dinner", PEOPLE)).toBe("emma");
  });

  test("no name in the title, no person", () => {
    expect(matchPersonByName("Dentist", PEOPLE)).toBeNull();
    expect(matchPersonByName("", PEOPLE)).toBeNull();
    expect(matchPersonByName("Emma eye contact follow up", [])).toBeNull();
  });
});

test.describe("rules first, names as the fallback", () => {
  const RULES: PersonMappingRule[] = [
    { id: "r1", person_id: "lisa", match_type: "contains", pattern: "dental", priority: 1 },
  ];

  test("a matching rule beats the name in the title", () => {
    expect(matchPersonForEvent("Emma dental follow up", RULES, PEOPLE)).toBe("lisa");
  });

  test("rule priority still decides between rules, before names are consulted", () => {
    const rules: PersonMappingRule[] = [
      { id: "r1", person_id: "lisa", match_type: "contains", pattern: "dental", priority: 1 },
      { id: "r2", person_id: "emma", match_type: "contains", pattern: "dental", priority: 5 },
    ];
    expect(matchPersonForEvent("Emma dental follow up", rules, PEOPLE)).toBe("emma");
  });

  test("with no rule matching, the title's name is used", () => {
    expect(matchPersonForEvent("Emma eye contact follow up", RULES, PEOPLE)).toBe("emma");
    expect(matchPersonForEvent("Emma eye contact follow up", [], PEOPLE)).toBe("emma");
  });

  test("without people, behaviour is exactly the old rules-only one", () => {
    expect(matchPersonForEvent("Emma eye contact follow up", RULES)).toBeNull();
    expect(matchPersonForEvent("Emma dental follow up", RULES)).toBe("lisa");
    expect(matchPersonForEvent("Emma dental follow up", RULES, [])).toBe("lisa");
  });
});

test.describe("every sync path feeds the fallback its family's people", () => {
  const read = (...p: string[]) => codeOnly(readFileSync(join(__dirname, "..", "src", ...p), "utf8"));

  test("ICS and CalDAV call the matcher with rules and people alike", () => {
    for (const file of [["lib", "ics-sync.ts"], ["lib", "caldav-sync.ts"]] as const) {
      const source = read(...file);
      expect(source, file.join("/")).toContain("matchPersonForEvent(ev.title, mappingRules, people)");
      expect(source, file.join("/")).not.toContain("mappingRules.length > 0");
    }
  });

  test("the ICS paths load the people for the family being synced", () => {
    expect(read("lib", "ics-sync.ts")).toContain("familyMembers(supabase, familyId)");
    expect(read("app", "api", "cron", "sync-ics", "route.ts")).toContain("familyMembers(supabase, familyId)");
  });

  test("the CalDAV paths load the people for the family being synced", () => {
    const lib = read("lib", "caldav-sync.ts");
    expect(lib).toContain("getFamilyPeople(familyId)");
    expect(read("app", "api", "caldav", "calendars", "route.ts")).toContain("getFamilyPeople(payload.family_id)");
  });

  test("the calendar page pre-selects from names as well as rules", () => {
    const source = read("app", "calendar", "page.tsx");
    expect(source).toContain("matchPersonForEvent(title, mappingRules, people ?? [])");
  });
});
