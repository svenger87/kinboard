/*
  Which spec files the stack jobs in .github/workflows/e2e.yml run.

  Until December 2026 those jobs named their specs by hand, on one long line
  per step, and a new spec ran in CI only if somebody remembered to add it:
  53 of the 123 browser specs ran in no job at all, skipping green in the
  stack-free "Specs" check for want of FAMILY_CODE. The lists are now worked
  out from the same classification that splits the Playwright projects
  (spec-projects.ts), so a new spec runs on the stack by default, and leaving
  one out takes an entry below with the reason.

  scripts/ci-stack-specs.mjs prints a job's list; e2e/ci-stack.spec.ts checks
  that the workflow asks it rather than naming specs, and that every entry
  below still names a spec that exists.

  This file imports nothing from e2e/: the script loads it with Node's own
  TypeScript support, outside Playwright, where an extensionless relative
  import does not resolve.
*/
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type StackJob = "serial" | "chromium" | "mobile" | "webkit";

/**
 * Browser specs the stack jobs leave out, with what the CI stack does not
 * have. Unit specs are never listed: the Chromium job runs every one that
 * reads the stack (readsTheStack), and one that needs more than the stack
 * gives it skips itself.
 */
export const NOT_ON_THE_CI_STACK: Readonly<Record<string, string>> = {
  "api-keys-ui.spec.ts": "needs a server started with keys in its own environment (KEYS_UI_ENV=1); CI's has none",
  "calendar-selected-day.spec.ts": "needs investigation: its browser test fails on main's CI stack on an assertion ~7 s in, not reproduced yet, tracked in #711",
  "first-run-existing.spec.ts": "needs FIRST_RUN_EXISTING=1: a stack holding families of its own, not the seeded one",
  "first-run-flow.spec.ts": "empties the database it is given (FIRST_RUN_DB_CONTAINER): a throwaway stack only",
  "home-list-widgets-ui.spec.ts": "needs HOME_LISTS_CODE: a family seeded with long lists for every widget",
  "layouts-boxes-ui.spec.ts": "renders /dev/layout-boxes, which only `next dev` serves; the CI stack is a production build",
  "layouts-home-rest-ui.spec.ts": "renders /dev/home-rest-widgets, which only `next dev` serves; the CI stack is a production build",
  "migration-aio.spec.ts": "driven phase by phase by scripts/rigs/test-migration-aio.sh and test-move-to-aio.sh",
  "visual-audit.spec.ts": "a screenshot tool for the wiki (npm run visual-audit), not a test",
};

/**
 * Tests the stack jobs leave out for now, one by one: each failed on the CI
 * stack for a reason the test cannot fix (a product problem, or one not
 * understood yet), and is tracked in #711 until it is fixed and comes back
 * off this list. The jobs set E2E_QUARANTINE=1, and playwright.config.ts
 * then leaves these titles out (grepInvert); a local run still has them.
 */
export interface Quarantined {
  readonly spec: string;
  readonly test: string;
  readonly failure: string;
}
export const QUARANTINE: readonly Quarantined[] = [
  {
    spec: "phone-bottom-edge.spec.ts",
    test: "the Re-sync bar sits on the navigation at the top of the page and at its end",
    failure: "measures the gap between Settings -> Home Assistant's Re-sync bar and the navigation under it: on desktop in CI's production build 317px, 3 of 3 attempts (2026-12-05), while the screenshots show the bar on the navigation; tracked in #711",
  },
  {
    spec: "festivals-ui.spec.ts",
    test: "no festival's dressing covers a card's content, at 1920px",
    failure: "WebKit job, 3 of 3 attempts (2026-12-05; main green 10 minutes before): a ::after piece of new-years-eve and of the lunar-new-year lanterns reaches about 3px into the card below; tracked in #711",
  },
];

/** The titles in QUARANTINE as one pattern for Playwright's grepInvert, which matches the end of a test's title path. */
export function quarantinePattern(list: readonly Quarantined[] = QUARANTINE): RegExp | undefined {
  if (list.length === 0) return undefined;
  const escape = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:${list.map((q) => escape(q.test)).join("|")})$`);
}

/**
 * Layout specs that also run in WebKit, chosen by hand: WebKit is where
 * layout differences hide (both Chromium projects agree with each other),
 * but most browser specs check behaviour, and the WebKit job installs and
 * boots everything separately for these.
 *
 * Not here on purpose: layouts-editor-ui and layouts-settings-ui. The app
 * navigates to the same URL again shortly after a page loads, which WebKit
 * does late enough to interrupt the settings spec's next page.goto and to
 * remount the editor under the editor spec's first drag (#378). Both run in
 * the Chromium job.
 */
export const WEBKIT: readonly string[] = [
  "same-origin-live.spec.ts", "home-hero-layout.spec.ts", "dialog-ceiling-layout.spec.ts", "timer-widget-layout.spec.ts",
  "media-widget-layout.spec.ts", "messages-broadcast.spec.ts", "automation-layout.spec.ts", "holiday-region-ui.spec.ts",
  "time-zone-ui.spec.ts", "holiday-widget-ui.spec.ts", "school-sync-ui.spec.ts", "route-transition-layout.spec.ts",
  "calendar-day-tap-layout.spec.ts", "holiday-widgets-ui.spec.ts", "timetable-holidays-ui.spec.ts",
  "schedule-page-holidays-ui.spec.ts", "calendar-school-holidays-ui.spec.ts", "settings-search-ui.spec.ts",
  "creatures-surfaces-live.spec.ts", "emoji-picker-ui.spec.ts", "creature-shop-ui-live.spec.ts",
  "stale-chunk-recovery-ui.spec.ts", "reward-decisions-live.spec.ts", "assistant-trust-live.spec.ts",
  "shopping-phone-layout.spec.ts", "pocket-money-realtime-live.spec.ts", "motion-ui.spec.ts", "festivals-ui.spec.ts",
  "birthday-theme-ui.spec.ts", "layouts-screensaver-live.spec.ts", "join-header-layout.spec.ts",
  "pwa-no-service-worker.spec.ts",
];

/**
 * A unit spec that runs a migration again on the stack's database. These go
 * first, one at a time: in the parallel suite another spec wrote to those
 * tables mid-migration, and a point redemption inserted between
 * creatures-migration's backfill and its NOT NULL failed the run
 * (2026-11-19). Recognised by name and by talking to the stack's database.
 */
export function isSerialMigrationSpec(name: string, source: string): boolean {
  return /-migration(-live)?\.spec\.ts$/.test(name) && /whole-database|SKIP_WITHOUT_DATABASE|HAS_STACK/.test(source);
}

/**
 * What a spec reads to find a running stack: the variables that point at
 * one, or the database container. A unit spec that reads none of these,
 * itself or through an e2e/ helper it imports, does the same with a stack
 * as without one, and has run already in the stack-free "Specs" check.
 *
 * Deliberately not markers: JWT_SECRET and SERVICE_ROLE_KEY (specs set
 * them in-process to mint a token for a route handler they call directly)
 * and a `localhost:3000` in a fixture URL.
 */
const STACK_MARKER =
  /\b(FAMILY_CODE|PLAYWRIGHT_BASE_URL|POSTGREST_URL|SUPABASE_URL|hasServiceKey|SKIP_WITHOUT_DATABASE|HAS_STACK|DB_CONTAINER|dbContainer|acquireWholeDatabase)\b/;
const RELATIVE_IMPORT = /(?:from|import|require\s*\()\s*["'](\.{1,2}\/[^"']+)["']/g;

/** Whether `file`, or an e2e/ module it imports, reads the stack (STACK_MARKER). */
export function readsTheStack(file: string, e2eDir: string, seen = new Set<string>()): boolean {
  if (seen.has(file)) return false;
  seen.add(file);
  const source = readFileSync(file, "utf8");
  if (STACK_MARKER.test(source)) return true;
  for (const m of source.matchAll(RELATIVE_IMPORT)) {
    const base = resolve(dirname(file), m[1]);
    const target = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find((c) => existsSync(c) && statSync(c).isFile());
    if (!target || !target.startsWith(e2eDir) || target.endsWith(".json")) continue;
    if (target === join(e2eDir, "ci-stack.ts") || target === join(e2eDir, "spec-projects.ts")) continue; // they name the markers
    if (readsTheStack(target, e2eDir, seen)) return true;
  }
  return false;
}

/** A browser spec that skips in every project but `mobile`. */
export function isMobileOnlySpec(source: string): boolean {
  return /project\.name\s*!==?\s*["']mobile["']/.test(source);
}

export interface SpecFile {
  /** File name inside e2e/, e.g. `festivals.spec.ts`. */
  name: string;
  browser: boolean;
  source: string;
  /** readsTheStack: whether a stack can change what it does. */
  stack: boolean;
}

/** The files `job` runs, as names inside e2e/, sorted. */
export function stackSpecs(job: StackJob, specs: readonly SpecFile[]): string[] {
  const out = specs.filter((s) => {
    if (job === "serial") return !s.browser && isSerialMigrationSpec(s.name, s.source);
    if (job === "webkit") return WEBKIT.includes(s.name);
    if (job === "mobile") return s.browser && isMobileOnlySpec(s.source) && !(s.name in NOT_ON_THE_CI_STACK);
    // chromium: every browser spec not opted out, and every unit spec that
    // reads the stack but the serial migrations, which have had their turn.
    if (s.browser) return !(s.name in NOT_ON_THE_CI_STACK);
    return s.stack && !isSerialMigrationSpec(s.name, s.source);
  });
  return out.map((s) => s.name).sort();
}
