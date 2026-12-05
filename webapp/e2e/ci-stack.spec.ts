import { expect, test } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { splitSpecs } from "./spec-projects";
import { NOT_ON_THE_CI_STACK, QUARANTINE, WEBKIT, quarantinePattern, readsTheStack, stackSpecs, type SpecFile } from "./ci-stack";

/**
 * The stack jobs in .github/workflows/e2e.yml run what e2e/ci-stack.ts works
 * out, so a new spec runs there without anybody adding it to a list. These
 * checks keep it that way: the workflow asks the script instead of naming
 * specs, every spec lands in a job or in the opt-out list with a reason,
 * and the lists name only specs that exist.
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

test("every browser spec runs in a stack job or is opted out with a reason", () => {
  const chromium = new Set(stackSpecs("chromium", specs));
  const nowhere = [...browser].filter((n) => !chromium.has(n) && !(n in NOT_ON_THE_CI_STACK));
  expect(nowhere).toEqual([]);
});

test("every unit spec that reads the stack runs in the Chromium job or among the migrations before it", () => {
  const ran = new Set([...stackSpecs("chromium", specs), ...stackSpecs("serial", specs)]);
  expect(specs.filter((s) => !s.browser && s.stack && !ran.has(s.name)).map((s) => s.name)).toEqual([]);
  // The ones the old hand-written list ran with a stack are among them.
  for (const name of ["pocket-money-live.spec.ts", "event-search-live.spec.ts", "notification-area-db.spec.ts", "todo-turns-db.spec.ts", "family-delete-db.spec.ts"]) {
    expect(ran.has(name), name).toBe(true);
  }
  // ...and never in both: a migration spec run in the parallel suite is the race the serial step exists for.
  const serial = stackSpecs("serial", specs);
  expect(serial.filter((n) => stackSpecs("chromium", specs).includes(n))).toEqual([]);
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
  const inAJob = new Set([...stackSpecs("serial", specs), ...stackSpecs("chromium", specs), ...stackSpecs("webkit", specs), ...stackSpecs("mobile", specs)]);
  for (const q of QUARANTINE) {
    expect(inAJob.has(q.spec), q.spec).toBe(true);
    // The title's words up to its first number or quote mark, as they stand in the source (a title may be built in a loop).
    const lead = q.test.split(/[0-9`$]/)[0].slice(0, 40);
    expect(readFileSync(join(E2E, q.spec), "utf8"), `${q.spec}: ${q.test}`).toContain(lead);
    expect(q.failure, q.test).toMatch(/tracked in #711/);
    expect(q.failure.length, q.test).toBeGreaterThan(40);
  }
  const yml = readFileSync(join(E2E, "..", "..", ".github", "workflows", "e2e.yml"), "utf8");
  expect(yml.match(/E2E_QUARANTINE: "1"/g)?.length, "every stack step leaves the quarantine out").toBe(3);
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
  for (const job of ["serial", "chromium", "mobile", "webkit"]) {
    expect(workflow, job).toContain(`scripts/ci-stack-specs.mjs ${job}`);
  }
});

test("the hand-named check finds a spec on a run line and ignores one in a comment", () => {
  expect(handNamedSpecs("        run: npx playwright test e2e/smoke.spec.ts e2e/a-b.spec.ts --project=desktop")).toEqual([
    "e2e/smoke.spec.ts",
    "e2e/a-b.spec.ts",
  ]);
  expect(handNamedSpecs("      # the suite itself shipped in v1.0.9 (webapp/e2e/smoke.spec.ts)")).toEqual([]);
});
