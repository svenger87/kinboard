/**
 * PostgREST's `or=(a,b)` filter, evaluated in JavaScript for the fake
 * database clients in the unit specs.
 *
 * Only the operators the app's `or` filters use: `is.null|true|false`,
 * `eq.<value>`, `lte` / `gte` (an ISO instant compared as one, a date as
 * text), each optionally negated with `not.`, and `and(...)` groups. Anything else throws, so
 * a fake can never quietly accept a filter it does not understand and pass a
 * test by matching everything.
 *
 * `get` returns `undefined` for "there is no such row" -- an event whose
 * embedded calendar does not exist. With `!inner`, PostgREST drops that
 * parent, so the whole filter fails; it must not read the missing column as
 * NULL and pass `google_calendar_id.is.null`.
 */
export function matchesOr(expr: string, get: (column: string) => unknown): boolean {
  return splitTerms(expr).some((term) => matchesTerm(term, get));
}

/** Split on the commas outside parentheses: `and(a,b),c` is two terms. */
function splitTerms(expr: string): string[] {
  const terms: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of expr) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (depth < 0) throw new Error(`bad or filter: ${expr}`);
    if (ch === "," && depth === 0) { terms.push(current); current = ""; } else current += ch;
  }
  terms.push(current);
  if (depth !== 0 || terms.some((t) => t.length === 0)) throw new Error(`bad or filter: ${expr}`);
  return terms;
}

/** An ISO instant compares as an instant, anything else (a date) as text. */
function compare(actual: unknown, raw: string): number {
  const a = String(actual);
  if (a.includes("T") && raw.includes("T")) return Date.parse(a) - Date.parse(raw);
  return a < raw ? -1 : a > raw ? 1 : 0;
}

function matchesTerm(term: string, get: (column: string) => unknown): boolean {
  // A nested `and(x,y)` (lib/all-day.ts overlapFilter): every part holds.
  const group = /^and\((.+)\)$/.exec(term);
  if (group) return splitTerms(group[1]).every((part) => matchesTerm(part, get));
  const m = /^([a-z_]+)\.(not\.)?(is|eq|lte|gte)\.(.+)$/.exec(term);
  if (!m) throw new Error(`unsupported or term: ${term}`);
  const [, column, not, op, raw] = m;
  const found = get(column);
  if (found === undefined) return false;
  const actual = found;
  let hit: boolean;
  if (op === "is") {
    if (raw === "null") hit = actual === null;
    else if (raw === "true") hit = actual === true;
    else if (raw === "false") hit = actual === false;
    else throw new Error(`unsupported is value: ${raw}`);
  } else if (op === "eq") {
    hit = String(actual) === raw;
  } else {
    // NULL compares as nothing, as in SQL.
    hit = actual !== null && (op === "lte" ? compare(actual, raw) <= 0 : compare(actual, raw) >= 0);
  }
  return not ? !hit : hit;
}
