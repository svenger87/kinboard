export type MatchType = "contains" | "starts_with" | "ends_with" | "regex";

export interface PersonMappingRule {
  id: string;
  person_id: string;
  match_type: MatchType;
  pattern: string;
  priority: number; // Higher = checked first
}

/**
 * Match an event title against a single rule
 */
export function matchesRule(title: string, rule: PersonMappingRule): boolean {
  const normalizedTitle = title.toLowerCase();
  const normalizedPattern = rule.pattern.toLowerCase();

  switch (rule.match_type) {
    case "contains":
      return normalizedTitle.includes(normalizedPattern);
    case "starts_with":
      return normalizedTitle.startsWith(normalizedPattern);
    case "ends_with":
      return normalizedTitle.endsWith(normalizedPattern);
    case "regex":
      try {
        const regex = new RegExp(rule.pattern, "i");
        return regex.test(title);
      } catch {
        // Invalid regex - treat as no match
        return false;
      }
    default:
      return false;
  }
}

export interface PersonNameCandidate {
  id: string;
  name: string;
}

/**
 * Split a title or a person's name into words. Anything that is not a
 * letter or a number separates words, so "Emma's ortho" gives
 * ["emma", "ortho"] and "Mary-Jane" gives ["mary", "jane"].
 */
function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0);
}

/**
 * The shortest a written-short name may be and still count as a
 * shortening of the stored one. Below this, everyday words collide
 * with names too easily ("Al" in "always", "Jo" in "jogging").
 */
const MIN_SHORTENING_LENGTH = 3;

/**
 * Does one title word name this part of a person's name? Either it is
 * the part itself, or it is the part written short — the everyday
 * shortening ("Matt" in a title for the stored "Matthew"). The reverse
 * never matches: a stored short name does not fire inside a longer
 * title word, so "Matt" stays silent in "Matteson" and "Sam" in
 * "Samantha". A family whose stored name is the short form and whose
 * titles use the long one can still say so with a mapping rule, which
 * always wins over this fallback.
 */
function wordNamesPart(word: string, part: string): boolean {
  if (word === part) return true;
  return (
    word.length >= MIN_SHORTENING_LENGTH &&
    word.length < part.length &&
    part.startsWith(word)
  );
}

/**
 * Find the person an event title names, or null when it names nobody.
 *
 * Every part of a person's stored name counts — "Matt Gao" answers to
 * "Matt" and to "Gao" — compared word by word, case-insensitively, so
 * a name never fires inside another word ("Emma" stays silent in
 * "Gemma"). When a title names two people ("Emma & Matthew Dental"),
 * the one named first in the title wins; a tie goes to the person
 * listed first in `people`. Deterministic, so a re-sync never
 * recolours an event between two runs.
 */
export function matchPersonByName(
  eventTitle: string,
  people: PersonNameCandidate[]
): string | null {
  const words = wordsOf(eventTitle);
  if (words.length === 0 || people.length === 0) return null;

  // A part more than one person carries — a family surname, most often:
  // "Anna Müller" and "Ben Müller" — says nothing about whose event it is.
  // Counting it would hand "Müller" in any title to whoever is listed
  // first, so it is left out; each person still answers to their own parts.
  const carriers = new Map<string, number>();
  for (const person of people) {
    for (const part of new Set(wordsOf(person.name))) {
      carriers.set(part, (carriers.get(part) ?? 0) + 1);
    }
  }

  let winner: string | null = null;
  let winnerAt = Number.POSITIVE_INFINITY;

  for (const person of people) {
    const parts = wordsOf(person.name).filter((part) => carriers.get(part) === 1);
    if (parts.length === 0) continue;
    for (let i = 0; i < words.length && i < winnerAt; i++) {
      if (parts.some((part) => wordNamesPart(words[i], part))) {
        winner = person.id;
        winnerAt = i;
        break;
      }
    }
  }

  return winner;
}

/**
 * Find the person_id for an event title. The family's mapping rules
 * are checked first, in priority order; when no rule matches and the
 * family's people are given, the title is matched against their names
 * (see matchPersonByName). Returns null when neither matches.
 */
export function matchPersonForEvent(
  eventTitle: string,
  rules: PersonMappingRule[],
  people?: PersonNameCandidate[]
): string | null {
  // Sort rules by priority (highest first)
  const sortedRules = [...rules].sort((a, b) => b.priority - a.priority);

  for (const rule of sortedRules) {
    if (matchesRule(eventTitle, rule)) {
      return rule.person_id;
    }
  }

  if (people && people.length > 0) {
    return matchPersonByName(eventTitle, people);
  }

  return null;
}

/**
 * Test multiple event titles against rules and return results
 */
export function testRules(
  eventTitles: string[],
  rules: PersonMappingRule[]
): { title: string; person_id: string | null; matchedRule: PersonMappingRule | null }[] {
  return eventTitles.map((title) => {
    const sortedRules = [...rules].sort((a, b) => b.priority - a.priority);
    for (const rule of sortedRules) {
      if (matchesRule(title, rule)) {
        return { title, person_id: rule.person_id, matchedRule: rule };
      }
    }
    return { title, person_id: null, matchedRule: null };
  });
}

// Match type labels (German)
export const MATCH_TYPE_LABELS: Record<MatchType, string> = {
  contains: "Enthält",
  starts_with: "Beginnt mit",
  ends_with: "Endet mit",
  regex: "Regex",
};
