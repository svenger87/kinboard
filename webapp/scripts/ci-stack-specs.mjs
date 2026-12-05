#!/usr/bin/env node
/*
  Print the spec files one stack job in .github/workflows/e2e.yml runs, as
  `e2e/<name>` paths separated by spaces, for `npx playwright test $(...)`.

    node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/ci-stack-specs.mjs <list> [--count]

  <list> is one of e2e/ci-stack.ts's CI_LISTS: serial, chromium and webkit
  (blocking), extended-serial, extended and extended-mobile (report only).

  The rules are in e2e/ci-stack.ts; which specs need a browser comes from
  e2e/spec-projects.ts, the same split playwright.config.ts uses. Both are
  TypeScript, loaded with Node's own type stripping (Node 22.18 or later).
  Run from webapp/.

  It exits non-zero rather than print an empty list: `playwright test` with
  no files runs every spec, which is not what an empty job means.
*/
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const e2e = resolve(here, "..", "e2e");
const { splitSpecs } = await import(join(e2e, "spec-projects.ts"));
const { CI_LISTS, ciList, readsTheStack } = await import(join(e2e, "ci-stack.ts"));

const [job, flag] = process.argv.slice(2);
if (!CI_LISTS.includes(job)) {
  console.error(`usage: ci-stack-specs.mjs <${CI_LISTS.join("|")}> [--count]`);
  process.exit(2);
}

const split = splitSpecs(e2e);
const spec = (file, browser) => ({ name: basename(file), browser, source: readFileSync(file, "utf8"), stack: readsTheStack(file, e2e) });
const specs = [...split.unit.map((f) => spec(f, false)), ...[...split.browser.keys()].map((f) => spec(f, true))];
const names = ciList(job, specs);
if (names.length === 0) {
  console.error(`ci-stack-specs: no specs for ${job}`);
  process.exit(1);
}
console.log(flag === "--count" ? String(names.length) : names.map((n) => `e2e/${n}`).join(" "));
