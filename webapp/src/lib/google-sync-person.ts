import type { createAdminClient } from "@/lib/db/server";
import {
  matchPersonForEvent,
  type PersonMappingRule,
  type PersonNameCandidate,
} from "@/lib/calendar-person-matcher";

/**
 * Who a synced Google event is for.
 *
 * Tiedenwerk writes the assignee into the event's private extended property
 * `person_id` (the screens via /api/google/events, assistants via the
 * Integration API), and sync reads it back. But the property lives in
 * Google, where Tiedenwerk does not control it: anyone who can edit a shared
 * Google calendar can set it, and two families connected to the same
 * calendar each read what the other wrote. The `events.person_id` foreign
 * key only checks that the person exists *somewhere*, so an unchecked value
 * put another family's person on this family's event. Now it is used only
 * when it names one of this family's people who is not in the recycle bin;
 * anything else is ignored and the event is assigned as if the property
 * were absent: the calendar's own person, then the mapping rules, then —
 * when the caller passes the family's people — a name written in the
 * title itself (see matchPersonByName in lib/calendar-person-matcher.ts).
 * The ICS and CalDAV paths resolve the same way through the matcher:
 * their own calendar person, the rules, then the title's name.
 */

type Db = ReturnType<typeof createAdminClient>;

/** Ids of the family's people who are not in the recycle bin. Throws on a database error. */
export async function familyPersonIds(db: Db, familyId: string): Promise<Set<string>> {
  const { data, error } = await (db as any)
    .from("people")
    .select("id")
    .eq("family_id", familyId)
    .is("deleted_at", null);
  if (error) throw error;
  return new Set(((data ?? []) as { id: string }[]).map((p) => p.id));
}

/**
 * The family's people who are not in the recycle bin, with their names —
 * the candidates the title name-matching fallback chooses between.
 * Throws on a database error.
 */
export async function familyMembers(db: Db, familyId: string): Promise<PersonNameCandidate[]> {
  const { data, error } = await (db as any)
    .from("people")
    .select("id, name")
    .eq("family_id", familyId)
    .is("deleted_at", null)
    // The matcher breaks a tie by this order, so it has to be stable or a
    // re-sync could recolour an event; created_at is the app's own order.
    .order("created_at")
    .order("id");
  if (error) throw error;
  return ((data ?? []) as { id: string; name: string }[]).map((p) => ({ id: p.id, name: p.name }));
}

export function syncedEventPersonId(args: {
  /** `extendedProperties.private.person_id` as Google returned it. */
  fromGoogle: unknown;
  familyPeople: Set<string>;
  calendarPersonId: string | undefined;
  title: string | null | undefined;
  mappingRules: PersonMappingRule[];
  /** The family's people, for the title name-matching fallback. */
  people?: PersonNameCandidate[];
}): string | undefined {
  const { fromGoogle, familyPeople, calendarPersonId, title, mappingRules, people } = args;
  if (typeof fromGoogle === "string" && familyPeople.has(fromGoogle)) return fromGoogle;
  if (calendarPersonId) return calendarPersonId;
  return matchPersonForEvent(title ?? "", mappingRules, people) || undefined;
}
