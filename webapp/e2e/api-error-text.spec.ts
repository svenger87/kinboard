import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { views } from "./helpers/route-source";

/**
 * API routes must not send raw database or library error text to the client.
 *
 * `{ error: error.message }` hands the caller whatever PostgREST, Postgres or
 * a library said: table and column names, constraint names, SQL fragments,
 * upstream hostnames. It tells a user nothing they can act on, and it varies
 * with versions, so no client can branch on it. lib/api-error.ts is the
 * contract instead: a stable `code`, a short message, and a correlation id
 * that matches the full detail in the server log (`logApiError`).
 *
 * The routes below still do it. The list may only shrink: a route that is
 * not on it, or one that does it more often than recorded, fails; a route
 * that has been fixed must be taken off (or its count lowered), so the list
 * never hides a regression behind an old allowance.
 */
const BASELINE: Record<string, number> = {
  "attention/simulate/route.ts": 1,
  "caldav/calendars/route.ts": 1,
  "caldav/events/route.ts": 2,
  "catalogue/[id]/route.ts": 2,
  "catalogue/route.ts": 2,
  "creatures/growth/route.ts": 1,
  "creatures/route.ts": 4,
  "cron/evaluate-attention/route.ts": 1,
  "devices/[id]/layout/route.ts": 4,
  "devices/[id]/route.ts": 2,
  "export/route.ts": 2,
  "family/route.ts": 1,
  "import/route.ts": 3,
  "layouts/defaults/route.ts": 2,
  "layouts/[id]/duplicate/route.ts": 2,
  "layouts/[id]/route.ts": 6,
  "layouts/route.ts": 3,
  "media-players/[id]/route.ts": 2,
  "media-players/route.ts": 2,
  "notifications/debug-trigger/route.ts": 1,
  "pocket-money/accounts/[id]/goals/route.ts": 3,
  "pocket-money/accounts/[id]/redemptions/route.ts": 1,
  "pocket-money/accounts/[id]/route.ts": 4,
  "pocket-money/accounts/[id]/transactions/route.ts": 1,
  "pocket-money/accounts/[id]/withdrawal-requests/route.ts": 2,
  "pocket-money/accounts/route.ts": 3,
  "pocket-money/goals/[id]/route.ts": 2,
  "rewards/[id]/route.ts": 2,
  "school-holidays/options/route.ts": 1,
  "school-holidays/sync/route.ts": 1,
  "settings/route.ts": 3,
  "setup/state/route.ts": 2,
  "tickers/[id]/route.ts": 3,
  "tickers/route.ts": 2,
  "timers/[id]/route.ts": 2,
  "timers/route.ts": 2,
  "vehicles/[id]/route.ts": 3,
  "vehicles/route.ts": 2,
};

const ROOT = join(__dirname, "..", "src", "app", "api");

/** `NextResponse.json(`, `Response.json(` or `apiError(` — every way a route answers with JSON. */
const RESPONSE_CALL = /(?:\bNextResponse\.json|\bResponse\.json|\bapiError)\s*\(/g;
/** An error object's text: `error.message`, `err?.message`, `insertError.message`, … */
const ERROR_TEXT = /\b(?:e|ex|err|error|\w+Error|\w+Err)\??\.message\b/;

/** How many JSON responses in this source carry an error object's message. */
function rawErrorResponses(source: string): number {
  // Comments and string contents blanked: a comment or a string that
  // mentions error.message is not a response sending it.
  const { code } = views(source);
  let count = 0;
  for (const call of code.matchAll(RESPONSE_CALL)) {
    let i = call.index! + call[0].length;
    const start = i;
    for (let depth = 1; i < code.length && depth > 0; i++) {
      if (code[i] === "(") depth++;
      else if (code[i] === ")") depth--;
    }
    if (ERROR_TEXT.test(code.slice(start, i))) count++;
  }
  return count;
}

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return routeFiles(full);
    return entry === "route.ts" ? [full] : [];
  });
}

function current(): Record<string, number> {
  const found: Record<string, number> = {};
  for (const file of routeFiles(ROOT)) {
    const n = rawErrorResponses(readFileSync(file, "utf8"));
    if (n > 0) found[relative(ROOT, file).split(sep).join("/")] = n;
  }
  return found;
}

test("no route sends raw error text beyond the recorded allowance", () => {
  const over = Object.entries(current())
    .filter(([rel, n]) => n > (BASELINE[rel] ?? 0))
    .map(([rel, n]) => `${rel}: ${n} (allowed ${BASELINE[rel] ?? 0}) — use apiError() and logApiError() from lib/api-error.ts`);
  expect(over).toEqual([]);
});

test("the allowance only shrinks: a fixed route comes off the list", () => {
  const found = current();
  const stale = Object.entries(BASELINE)
    .filter(([rel, n]) => (found[rel] ?? 0) < n)
    .map(([rel, n]) => `${rel}: recorded ${n}, now ${found[rel] ?? 0} — lower or remove the entry`);
  expect(stale).toEqual([]);
});

test("the scan sees the shapes it is meant to, and only those", () => {
  // Guards against the check going vacuous: if it stopped matching, the
  // first test would pass with nothing found.
  expect(Object.keys(current()).length).toBeGreaterThan(0);
  const leaks = [
    `return NextResponse.json({ error: error.message }, { status: 500 });`,
    `return NextResponse.json({ error: err instanceof Error ? err.message : "x" }, { status: 500 });`,
    `return NextResponse.json(\n  { error: insertError?.message, table },\n  { status: 500 },\n);`,
    `return apiError(err.message, "internal_error");`,
  ];
  for (const leak of leaks) expect(rawErrorResponses(leak), leak).toBe(1);
  const fine = [
    `await logApiError("rooms", error);\nreturn apiError("could not save the room", "internal_error");`,
    `// NextResponse.json({ error: error.message })\nreturn NextResponse.json({ ok: true });`,
    `return NextResponse.json({ error: "error.message is not sent" }, { status: 500 });`,
    `return NextResponse.json({ note: body.message });`,
  ];
  for (const ok of fine) expect(rawErrorResponses(ok), ok).toBe(0);
});
