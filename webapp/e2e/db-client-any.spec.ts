import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { views } from "./helpers/route-source";

/**
 * The database client must not be cast to `any`.
 *
 * The client is typed from src/types/database.generated.ts, which CI
 * regenerates from the migrations: a renamed column, a misspelt table or a
 * value of the wrong type fails to compile. `(supabase as any).from(...)`
 * switches all of that off for the whole query, so the same mistake compiles
 * and fails only when the query runs. The casts date from before the
 * generated types were complete; the typed client works without them.
 * Where a value genuinely does not fit a column's type (an interface going
 * into a json column, say), cast that value — lib/db/json.ts — not the client.
 *
 * The files below still do it. The list may only shrink: a file that is not
 * on it, or one that does it more often than recorded, fails; a file that
 * has been cleaned up must be taken off (or its count lowered), so the list
 * never hides a new cast behind an old allowance.
 */
const BASELINE: Record<string, number> = {
  "app/api/assistants/[id]/trust/route.ts": 1,
  "app/api/assistants/route.ts": 1,
  "app/api/attention/simulate/route.ts": 1,
  "app/api/caldav/calendars/route.ts": 5,
  "app/api/caldav/events/route.ts": 6,
  "app/api/camera-takeover/route.ts": 1,
  "app/api/catalog/barcode/route.ts": 1,
  "app/api/creatures/[personId]/purchases/route.ts": 1,
  "app/api/creatures/[personId]/route.ts": 1,
  "app/api/creatures/growth/route.ts": 1,
  "app/api/creatures/route.ts": 2,
  "app/api/creatures/shop-prices/route.ts": 1,
  "app/api/cron/close-task-days/route.ts": 1,
  "app/api/cron/google-sync/route.ts": 5,
  "app/api/cron/meal-prep-reminders/route.ts": 1,
  "app/api/cron/process-notifications/route.ts": 1,
  "app/api/cron/sync-ics/route.ts": 2,
  "app/api/cron/todo-reminders/route.ts": 1,
  "app/api/devices/[id]/display/route.ts": 1,
  "app/api/devices/[id]/kiosk/route.ts": 1,
  "app/api/devices/[id]/layout/route.ts": 1,
  "app/api/devices/[id]/route.ts": 2,
  "app/api/family/join-code/route.ts": 1,
  "app/api/family/route.ts": 1,
  "app/api/google/calendars/route.ts": 3,
  "app/api/google/callback/route.ts": 2,
  "app/api/google/contacts/route.ts": 1,
  "app/api/google/events/route.ts": 1,
  "app/api/google/sync/route.ts": 3,
  "app/api/holidays/region/route.ts": 1,
  "app/api/integration-tokens/route.ts": 3,
  "app/api/integration/v1/calendar/events/[id]/route.ts": 2,
  "app/api/integration/v1/calendar/events/route.ts": 2,
  "app/api/integration/v1/calendars/route.ts": 1,
  "app/api/integration/v1/family/summary/route.ts": 12,
  "app/api/integration/v1/info/route.ts": 1,
  "app/api/integration/v1/lists/[list]/[item]/route.ts": 5,
  "app/api/integration/v1/lists/[list]/route.ts": 1,
  "app/api/integration/v1/meals/[id]/route.ts": 2,
  "app/api/integration/v1/meals/route.ts": 4,
  "app/api/integration/v1/notes/[id]/route.ts": 4,
  "app/api/integration/v1/notes/route.ts": 1,
  "app/api/integration/v1/people/route.ts": 1,
  "app/api/integration/v1/rewards/requests/route.ts": 1,
  "app/api/integration/v1/vehicles/route.ts": 1,
  "app/api/integration/v1/weather/route.ts": 1,
  "app/api/layouts/[id]/duplicate/route.ts": 1,
  "app/api/layouts/[id]/route.ts": 2,
  "app/api/layouts/defaults/route.ts": 1,
  "app/api/layouts/route.ts": 2,
  "app/api/locale/route.ts": 2,
  "app/api/notifications/debug-trigger/route.ts": 3,
  "app/api/notifications/push-reset/route.ts": 2,
  "app/api/notifications/send-test/route.ts": 1,
  "app/api/notifications/subscribe/route.ts": 4,
  "app/api/photos/[id]/route.ts": 2,
  "app/api/pocket-money/accounts/[id]/goals/route.ts": 5,
  "app/api/pocket-money/accounts/[id]/redemptions/route.ts": 1,
  "app/api/pocket-money/accounts/[id]/route.ts": 3,
  "app/api/pocket-money/accounts/[id]/transactions/route.ts": 1,
  "app/api/pocket-money/accounts/[id]/withdrawal-requests/route.ts": 3,
  "app/api/pocket-money/accounts/route.ts": 4,
  "app/api/pocket-money/goal-image-search/route.ts": 1,
  "app/api/pocket-money/goals/[id]/route.ts": 5,
  "app/api/recipes/keep-image/route.ts": 1,
  "app/api/recycle-bin/route.ts": 4,
  "app/api/rewards/[id]/route.ts": 3,
  "app/api/rewards/route.ts": 1,
  "app/api/screen/route.ts": 1,
  "app/api/session/resume/route.ts": 1,
  "app/api/settings/route.ts": 3,
  "app/api/setup/complete/route.ts": 1,
  "app/api/update-status/route.ts": 4,
  "app/calendar/page.tsx": 1,
  "app/einkaufen/page.tsx": 1,
  "app/shopping/page.tsx": 1,
  "hooks/use-creatures.ts": 1,
  "hooks/use-meal-planner.ts": 2,
  "hooks/use-notification-preferences.ts": 1,
  "hooks/use-offline-queue.ts": 3,
  "hooks/use-offline-shopping.ts": 1,
  "hooks/use-point-rewards.ts": 5,
  "hooks/use-recipes.ts": 17,
  "hooks/use-supabase-queries.ts": 38,
  "hooks/use-todo-history.ts": 2,
  "lib/api-keys.ts": 3,
  "lib/attention/runner.ts": 1,
  "lib/caldav-sync.ts": 8,
  "lib/calendar-write-through.ts": 3,
  "lib/deep-health.ts": 1,
  "lib/family-time.ts": 2,
  "lib/google-calendar-auth.ts": 1,
  "lib/google-calendar-reconcile.ts": 4,
  "lib/google-sync-person.ts": 2,
  "lib/heartbeat.ts": 2,
  "lib/home/action-requests-live.ts": 1,
  "lib/home/catalogue.ts": 2,
  "lib/ics-sync.ts": 7,
  "lib/install-operator.ts": 3,
  "lib/instance-settings.ts": 2,
  "lib/integration-attention.ts": 1,
  "lib/integration-birthdays.ts": 5,
  "lib/integration-event-search.ts": 2,
  "lib/integration-idempotency.ts": 5,
  "lib/integration-pocket-money-sync.ts": 1,
  "lib/integration-pocket-money-transactions.ts": 1,
  "lib/integration-pocket-money.ts": 1,
  "lib/integration-recipes.ts": 11,
  "lib/integration-recycle-bin.ts": 4,
  "lib/integration-reward-decisions.ts": 1,
  "lib/integration-rewards.ts": 1,
  "lib/integration-schedule.ts": 1,
  "lib/integration-secrets.ts": 4,
  "lib/integration-shopping-sync.ts": 1,
  "lib/integration-store.ts": 4,
  "lib/integration-tasks.ts": 5,
  "lib/meal-plan-week.ts": 1,
  "lib/news-custom-feeds.ts": 1,
  "lib/oauth/enabled.ts": 2,
  "lib/oauth/store.ts": 1,
  "lib/push-sender.ts": 1,
  "lib/scheduled-backup/runner.ts": 2,
  "lib/school-days.ts": 5,
  "lib/settings-pin.ts": 2,
};

const ROOT = join(__dirname, "..", "src");

/** `(supabase as any)`, `(db as any)`: a client variable cast where it is used. */
const CAST_VARIABLE = /\(\s*(?:supabase|db)\s+as\s+any\s*\)/g;
/** `createAdminClient() as any`, `createClient() as any`: the client cast where it is made. */
const CAST_FACTORY = /\bcreate(?:Admin)?Client\([^()]*\)\s+as\s+any\b/g;

/** How many casts of the database client to `any` this source holds, comments and strings aside. */
function clientCasts(source: string): number {
  const { code } = views(source);
  return (code.match(CAST_VARIABLE)?.length ?? 0) + (code.match(CAST_FACTORY)?.length ?? 0);
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry) ? [full] : [];
  });
}

function current(): Record<string, number> {
  const found: Record<string, number> = {};
  for (const file of sourceFiles(ROOT)) {
    const n = clientCasts(readFileSync(file, "utf8"));
    if (n > 0) found[relative(ROOT, file).split(sep).join("/")] = n;
  }
  return found;
}

test("no file casts the database client to any beyond the recorded allowance", () => {
  const over = Object.entries(current())
    .filter(([rel, n]) => n > (BASELINE[rel] ?? 0))
    .map(([rel, n]) => `${rel}: ${n} (allowed ${BASELINE[rel] ?? 0}) — use the typed client; cast a value, not the client`);
  expect(over).toEqual([]);
});

test("the allowance only shrinks: a cleaned-up file comes off the list", () => {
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
  const casts = [
    `const { data } = await (supabase as any).from("todos").select("*");`,
    `await ( db as any )\n  .from("rooms")\n  .delete();`,
    `const db = createAdminClient() as any;`,
    `const { error } = await (createClient() as any).from("x").insert(row);`,
    `const db = createAdminClient({ actor: "integration" }) as any;`,
  ];
  for (const cast of casts) expect(clientCasts(cast), cast).toBe(1);
  const fine = [
    `const { data } = await supabase.from("todos").select("*");`,
    `// (supabase as any) is how this used to read\nconst x = 1;`,
    `const label = "(db as any)";`,
    `const row = (data as any).value;`,
    `const w = (window as any).__ENV;`,
    `const rpc = db as unknown as RpcClient;`,
  ];
  for (const ok of fine) expect(clientCasts(ok), ok).toBe(0);
});
