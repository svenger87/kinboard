import { expect, test } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { splitSpecs } from "./spec-projects";
import { BLOCKING_CHROMIUM, BLOCKING_SERIAL, CI_LISTS, NOT_ON_THE_CI_STACK, QUARANTINE, WEBKIT, ciList, quarantinePattern, readsTheStack, stackSpecs, type SpecFile } from "./ci-stack";

/**
 * The stack jobs in .github/workflows/e2e.yml run what e2e/ci-stack.ts works
 * out, so a new spec runs there without anybody adding it to a list: in the
 * blocking tier if it is on a hand-proven list, in the extended (report
 * only) tier otherwise. These checks keep it that way: the workflow asks the
 * script instead of naming specs, every stack spec is in exactly one tier or
 * in the opt-out list with a reason, and the lists name only specs that
 * exist.
 */

const E2E = __dirname;
const WORKFLOW = join(E2E, "..", "..", ".github", "workflows", "e2e.yml");
const split = splitSpecs(E2E);
const spec = (f: string, browser: boolean): SpecFile =>
  ({ name: basename(f), browser, source: readFileSync(f, "utf8"), stack: readsTheStack(f, E2E) });
const specs: SpecFile[] = [...split.unit.map((f) => spec(f, false)), ...[...split.browser.keys()].map((f) => spec(f, true))];
const browser = new Set(specs.filter((s) => s.browser).map((s) => s.name));

/** The workflow's shell lines, comments left out. */
function runLines(workflow: string): string[] {
  return workflow.split("\n").filter((l) => !/^\s*#/.test(l));
}

/** Spec files a workflow names by hand on a line that runs something. */
function handNamedSpecs(workflow: string): string[] {
  return runLines(workflow).flatMap((l) => [...l.matchAll(/\be2e\/[\w.-]+\.spec\.ts\b/g)].map((m) => m[0]));
}

const list = (l: (typeof CI_LISTS)[number]) => new Set(ciList(l, specs));
const blocking = new Set([...BLOCKING_SERIAL, ...BLOCKING_CHROMIUM]);
const extended = new Set([...list("extended"), ...list("extended-serial")]);

test("every browser spec runs in one tier or is opted out with a reason, never two of these", () => {
  for (const n of browser) {
    const where = [blocking.has(n) && "blocking", extended.has(n) && "extended", n in NOT_ON_THE_CI_STACK && "opted out"].filter(Boolean);
    expect(where, n).toHaveLength(1);
  }
});

test("the blocking lists name specs that exist, none opted out, a migration spec only in the serial one", () => {
  for (const n of [...BLOCKING_SERIAL, ...BLOCKING_CHROMIUM]) {
    expect(existsSync(join(E2E, n)), `${n} is blocking but does not exist`).toBe(true);
    expect(n in NOT_ON_THE_CI_STACK, `${n} is blocking and opted out`).toBe(false);
  }
  const migrations = stackSpecs("serial", specs);
  expect(BLOCKING_CHROMIUM.filter((n) => migrations.includes(n))).toEqual([]);
  expect(BLOCKING_SERIAL.filter((n) => BLOCKING_CHROMIUM.includes(n))).toEqual([]);
});

test("every unit spec that reads the stack runs in exactly one tier, migrations one at a time", () => {
  for (const s of specs.filter((x) => !x.browser && x.stack)) {
    expect([blocking.has(s.name), extended.has(s.name)].filter(Boolean), s.name).toHaveLength(1);
  }
  const ran = new Set([...blocking, ...extended]);
  // The ones the old hand-written list ran with a stack are among them.
  for (const name of ["pocket-money-live.spec.ts", "event-search-live.spec.ts", "notification-area-db.spec.ts", "todo-turns-db.spec.ts", "family-delete-db.spec.ts"]) {
    expect(ran.has(name), name).toBe(true);
  }
  // A migration spec is never in a parallel list: that race is what the one-at-a-time steps exist for.
  const serial = stackSpecs("serial", specs);
  expect(serial.filter((n) => list("extended").has(n) || BLOCKING_CHROMIUM.includes(n))).toEqual([]);
  expect(serial.every((n) => BLOCKING_SERIAL.includes(n) || list("extended-serial").has(n))).toBe(true);
  expect(serial).toEqual(expect.arrayContaining(["creatures-migration.spec.ts", "rooms-migration.spec.ts"]));
});

test("the opt-out and WebKit lists name browser specs that exist, each opt-out with its reason", () => {
  for (const [name, reason] of Object.entries(NOT_ON_THE_CI_STACK)) {
    expect(existsSync(join(E2E, name)), `${name} is opted out but does not exist`).toBe(true);
    expect(browser.has(name), `${name} is a unit spec: unit specs skip themselves, they are never opted out`).toBe(true);
    expect(reason.length, `${name} needs a reason`).toBeGreaterThan(20);
  }
  for (const name of WEBKIT) {
    expect(browser.has(name), `${name} is in WEBKIT but is not a browser spec that exists`).toBe(true);
    expect(name in NOT_ON_THE_CI_STACK, `${name} is in WEBKIT and opted out`).toBe(false);
  }
});

test("each quarantined test is in a spec the stack jobs run, says what it showed, and is tracked in #711", () => {
  const inAJob = new Set(CI_LISTS.flatMap((l) => ciList(l, specs)));
  for (const q of QUARANTINE) {
    expect(inAJob.has(q.spec), q.spec).toBe(true);
    // The title's words up to its first number or quote mark, as they stand in the source (a title may be built in a loop).
    const lead = q.test.split(/[0-9`$]/)[0].slice(0, 40);
    expect(readFileSync(join(E2E, q.spec), "utf8"), `${q.spec}: ${q.test}`).toContain(lead);
    expect(q.failure, q.test).toMatch(/tracked in #711/);
    expect(q.failure.length, q.test).toBeGreaterThan(40);
  }
  // Every step that runs Playwright on the stack leaves the quarantine out.
  const steps = readFileSync(WORKFLOW, "utf8").split(/\n(?=      - name: )/).filter((b) => /npx playwright test/.test(b));
  expect(steps.length).toBeGreaterThan(2);
  for (const step of steps) expect(step, step.split("\n")[0]).toContain('E2E_QUARANTINE: "1"');
});

test("the quarantine pattern leaves out exactly the listed title, not one it is the start of or a sibling", () => {
  const p = quarantinePattern([{ spec: "x.spec.ts", test: "a (b) at 1920px", failure: "" }])!;
  expect(p.test(" x.spec.ts suite a (b) at 1920px")).toBe(true);
  expect(p.test(" x.spec.ts suite a (b) at 320px")).toBe(false);
  expect(p.test(" x.spec.ts suite a (b) at 1920px, again")).toBe(false);
  expect(quarantinePattern([])).toBeUndefined();
});

test("e2e.yml asks scripts/ci-stack-specs.mjs for every list and names no spec by hand", () => {
  const workflow = readFileSync(WORKFLOW, "utf8");
  expect(handNamedSpecs(workflow)).toEqual([]);
  for (const l of CI_LISTS) {
    expect(workflow, l).toMatch(new RegExp(`scripts/ci-stack-specs\\.mjs ${l}(?![\\w-])`));
  }
  // The extended tier reports and never fails the workflow; the blocking one does.
  expect(workflow).toContain("continue-on-error: ${{ matrix.tier == 'extended' }}");
});

test("the hand-named check finds a spec on a run line and ignores one in a comment", () => {
  expect(handNamedSpecs("        run: npx playwright test e2e/smoke.spec.ts e2e/a-b.spec.ts --project=desktop")).toEqual([
    "e2e/smoke.spec.ts",
    "e2e/a-b.spec.ts",
  ]);
  expect(handNamedSpecs("      # the suite itself shipped in v1.0.9 (webapp/e2e/smoke.spec.ts)")).toEqual([]);
});
