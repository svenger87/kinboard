#!/usr/bin/env node
/**
 * The translation checker CI runs on every push (RFC-015 §4.4).
 *
 *   node scripts/check-i18n.mjs            check messages/*.json and the desktop app
 *   npm run i18n:check                     the same
 *
 * English (messages/en.json) is the source. Every other catalog is checked
 * against it, and against src/i18n/locales.ts, which says whether a language
 * is "maintained" (complete, CI fails on a missing key) or "community" (any
 * coverage, missing keys read in English and are reported here).
 *
 *   check                                         maintained   community
 *   valid JSON, keys absent from en, empty values  fail         fail
 *   missing keys                                   fail         coverage
 *   ICU parses (@formatjs/icu-messageformat-parser) fail        fail
 *   placeholder and tag names match en             fail         fail
 *   every plural has `other`                        fail         fail
 *   plural categories the language needs           fail         report
 *   a catalog file with no registry entry, or a
 *   registry entry with no catalog                 fail         fail
 *
 * "The plural categories the language needs" are the ones Intl.PluralRules
 * picks for the whole numbers 0–200: one/other for en, de and fr, only other
 * for zh, one/few/many for pl. French's `many` (for a million and up) is not
 * required, because ICU falls back to `other` there and the sentence still
 * reads right. An exact selector covers its number: `=1 {…}` covers `one` in
 * a language where `one` is only 1.
 *
 * It also checks the desktop app's own dictionary (desktop/ui/i18n.js): the
 * same languages as the registry, each with exactly English's keys and
 * `{name}` placeholders.
 *
 * A coverage table goes to $GITHUB_STEP_SUMMARY when it is set. Options, for
 * the tests in e2e/check-i18n.spec.ts: --messages <dir>, --registry <file>,
 * --desktop <file> (or --desktop none).
 */
import { readFileSync, readdirSync, appendFileSync, existsSync } from "node:fs";
import { dirname, join, resolve, basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import { parse, TYPE } from "@formatjs/icu-messageformat-parser";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEBAPP = resolve(HERE, "..");

/** Flatten a nested catalog into [key, value] pairs ("a.b.c"). Non-string leaves are reported as such. */
export function flatten(obj, prefix = "", out = new Map()) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) flatten(v, key, out);
    else out.set(key, v);
  }
  return out;
}

/**
 * What a message needs from its caller: argument names (`{count}`,
 * `{n, plural, …}`) and rich-text tags (`<link>`), plus every plural in it.
 */
export function analyse(message) {
  const ast = parse(message);
  const names = new Set();
  const plurals = [];
  const walk = (nodes) => {
    for (const node of nodes) {
      switch (node.type) {
        case TYPE.argument:
        case TYPE.number:
        case TYPE.date:
        case TYPE.time:
          names.add(node.value);
          break;
        case TYPE.select:
          names.add(node.value);
          for (const option of Object.values(node.options)) walk(option.value);
          break;
        case TYPE.plural:
          names.add(node.value);
          plurals.push({ name: node.value, ordinal: node.pluralType === "ordinal", selectors: Object.keys(node.options) });
          for (const option of Object.values(node.options)) walk(option.value);
          break;
        case TYPE.tag:
          names.add(`<${node.value}>`);
          walk(node.children);
          break;
        default:
          break;
      }
    }
  };
  walk(ast);
  return { names, plurals };
}

/** The plural categories `locale` uses for the whole numbers 0–200, each with the numbers that pick it. */
export function neededCategories(locale, ordinal = false) {
  const rules = new Intl.PluralRules(locale, { type: ordinal ? "ordinal" : "cardinal" });
  const byCategory = new Map();
  for (let n = 0; n <= 200; n++) {
    const category = rules.select(n);
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category).push(n);
  }
  return byCategory;
}

/** The categories a plural lacks: neither its keyword nor an exact selector for every number that picks it. */
export function missingCategories(locale, plural) {
  const missing = [];
  for (const [category, numbers] of neededCategories(locale, plural.ordinal)) {
    if (category === "other") continue; // checked on its own, for every language
    if (plural.selectors.includes(category)) continue;
    if (numbers.every((n) => plural.selectors.includes(`=${n}`))) continue;
    missing.push(category);
  }
  return missing;
}

/**
 * Arguments a translation may use although English doesn't, because its
 * grammar needs them and the caller passes them anyway (checked at the call
 * site). English says "{names} will show…" for one device or five; German and
 * French conjugate, so they need {count}. Anything not listed here must use
 * exactly English's arguments: an argument the caller doesn't pass breaks the
 * whole message at runtime, and one left out loses information.
 */
export const EXTRA_ARGUMENTS = {
  "settings.layouts.delete.devicesBuiltIn": ["count"], // src/app/settings/layouts/page.tsx
  "settings.layouts.delete.devicesDefault": ["count"],
};

const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
const list = (set) => [...set].sort().join(", ") || "none";

/**
 * Check every catalog against English. `catalogs` maps a language code to its
 * parsed JSON; `registry` is the LOCALES array. Returns the problems (each
 * `{ locale, key, problem, fatal }`) and a coverage row per language.
 */
export function checkCatalogs(catalogs, registry) {
  const problems = [];
  const report = (locale, key, problem, fatal = true) => problems.push({ locale, key, problem, fatal });
  const status = new Map(registry.map((l) => [l.code, l.status]));

  for (const code of status.keys()) {
    if (!catalogs[code]) report(code, "", `the registry lists ${code}, but messages/${code}.json is missing`);
  }
  for (const code of Object.keys(catalogs)) {
    if (!status.has(code)) report(code, "", `messages/${code}.json has no entry in src/i18n/locales.ts`);
  }

  const en = catalogs.en ? flatten(catalogs.en) : new Map();
  const source = new Map();
  for (const [key, value] of en) {
    if (typeof value !== "string") { report("en", key, "is not a string"); continue; }
    if (value.trim() === "") { report("en", key, "is empty"); continue; }
    try {
      source.set(key, analyse(value));
    } catch (error) {
      report("en", key, `does not parse as ICU: ${error.message}`);
    }
  }
  // English's own plurals need English's categories.
  for (const [key, { plurals }] of source) {
    for (const plural of plurals) {
      if (!plural.selectors.includes("other")) report("en", key, `plural {${plural.name}} has no "other"`);
      const missing = missingCategories("en", plural);
      if (missing.length) report("en", key, `plural {${plural.name}} lacks ${missing.join(", ")}`);
    }
  }

  const coverage = [];
  for (const [code, catalog] of Object.entries(catalogs)) {
    if (code === "en") continue;
    const maintained = status.get(code) !== "community";
    const flat = flatten(catalog);
    let translated = 0;
    for (const [key, value] of flat) {
      if (!en.has(key)) { report(code, key, "is not in en.json (a typo or a stale key; it cannot fall back)"); continue; }
      if (typeof value !== "string") { report(code, key, "is not a string"); continue; }
      if (value.trim() === "") { report(code, key, "is empty"); continue; }
      let mine;
      try {
        mine = analyse(value);
      } catch (error) {
        report(code, key, `does not parse as ICU: ${error.message}`);
        continue;
      }
      translated++;
      const theirs = source.get(key);
      if (!theirs) continue; // English itself is broken here, reported above
      const allowed = new Set([...theirs.names, ...(EXTRA_ARGUMENTS[key] ?? [])]);
      const dropped = [...theirs.names].filter((n) => !mine.names.has(n));
      const unknown = [...mine.names].filter((n) => !allowed.has(n));
      if (dropped.length || unknown.length) {
        report(code, key, `placeholders differ from en: en has ${list(theirs.names)}, ${code} has ${list(mine.names)}`);
      }
      for (const plural of mine.plurals) {
        if (!plural.selectors.includes("other")) report(code, key, `plural {${plural.name}} has no "other"`);
        const missing = missingCategories(code, plural);
        if (missing.length) report(code, key, `plural {${plural.name}} lacks ${missing.join(", ")}, which ${code} needs`, maintained);
      }
    }
    const missingKeys = [...en.keys()].filter((key) => !flat.has(key));
    if (maintained) for (const key of missingKeys) report(code, key, "is missing (a maintained language must be complete)");
    coverage.push({ code, status: maintained ? "maintained" : "community", total: en.size, translated, missing: missingKeys.length });
  }
  return { problems, coverage };
}

/**
 * Load desktop/ui/i18n.js the way the app does (a script that sets
 * `window.tiedenwerkI18n`), and return its whole string table.
 */
export function loadDesktopStrings(file) {
  const code = readFileSync(file, "utf8").replace(/const strings = /, "const strings = globalThis.__strings = ");
  const sandbox = {
    window: {},
    navigator: { languages: ["en"], language: "en" },
    document: { documentElement: {}, querySelectorAll: () => [] },
  };
  vm.runInNewContext(code, sandbox, { filename: file });
  return sandbox.__strings;
}

/** The desktop app speaks exactly the registry's languages, each with English's keys and placeholders. */
export function checkDesktop(strings, registry) {
  const problems = [];
  const report = (locale, key, problem) => problems.push({ locale, key, problem, fatal: true, where: "desktop/ui/i18n.js" });
  const codes = new Set(registry.map((l) => l.code));
  for (const code of codes) if (!strings[code]) report(code, "", "the registry lists this language, the desktop app has no strings for it");
  for (const code of Object.keys(strings)) if (!codes.has(code)) report(code, "", "the desktop app has strings for a language the registry doesn't list");
  const en = strings.en ?? {};
  const vars = (text) => new Set([...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]));
  for (const [code, table] of Object.entries(strings)) {
    if (code === "en") continue;
    for (const key of Object.keys(en)) if (!(key in table)) report(code, key, "is missing");
    for (const [key, value] of Object.entries(table)) {
      if (!(key in en)) { report(code, key, "is not in the English table"); continue; }
      if (typeof value !== "string" || value.trim() === "") { report(code, key, "is empty"); continue; }
      const mine = vars(value);
      const theirs = vars(en[key]);
      if (!sameSet(mine, theirs)) report(code, key, `placeholders differ from en: en has ${list(theirs)}, ${code} has ${list(mine)}`);
    }
  }
  return problems;
}

/** Coverage rounded down, so 5925 of 5926 never shows as 100%. */
const percent = (row) => `${(Math.floor((row.translated / row.total) * 1000) / 10).toFixed(1)}%`;

function option(args, name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

async function main() {
  const args = process.argv.slice(2);
  const messagesDir = resolve(option(args, "--messages", join(WEBAPP, "messages")));
  const registryFile = resolve(option(args, "--registry", join(WEBAPP, "src", "i18n", "locales.ts")));
  const desktopOption = option(args, "--desktop", join(WEBAPP, "..", "desktop", "ui", "i18n.js"));

  const { LOCALES } = await import(pathToFileURL(registryFile).href);

  const problems = [];
  const catalogs = {};
  for (const file of readdirSync(messagesDir).filter((f) => f.endsWith(".json")).sort()) {
    const code = basename(file, ".json");
    try {
      catalogs[code] = JSON.parse(readFileSync(join(messagesDir, file), "utf8"));
    } catch (error) {
      problems.push({ locale: code, key: "", problem: `is not valid JSON: ${error.message}`, fatal: true });
    }
  }
  const result = checkCatalogs(catalogs, LOCALES);
  problems.push(...result.problems);
  if (desktopOption !== "none" && existsSync(desktopOption)) {
    problems.push(...checkDesktop(loadDesktopStrings(desktopOption), LOCALES));
  }

  const fatal = problems.filter((p) => p.fatal);
  const notes = problems.filter((p) => !p.fatal);
  const line = (p) => `  ${p.where ? `${p.where} ${p.locale}` : `${p.locale}.json`}${p.key ? ` ${p.key}` : ""}: ${p.problem}`;
  if (notes.length) console.log(`Reported, not failing (community languages):\n${notes.map(line).join("\n")}\n`);
  for (const row of result.coverage) {
    console.log(`${row.code} (${row.status}): ${row.translated}/${row.total} keys, ${percent(row)}${row.missing ? `, ${row.missing} missing (read in English)` : ""}`);
  }

  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    const rows = result.coverage.map((r) => `| ${r.code} | ${r.status} | ${r.translated} / ${r.total} | ${percent(r)} | ${r.missing} |`);
    appendFileSync(
      summary,
      [
        "### Translations",
        "",
        "| Language | Status | Keys | Coverage | Falls back to English |",
        "|---|---|---|---|---|",
        ...rows,
        "",
        fatal.length ? `**${fatal.length} problem(s)** — see the job log.` : "No problems.",
        "",
      ].join("\n"),
    );
  }

  if (fatal.length) {
    console.log(`\n${fatal.length} problem(s):\n${fatal.map(line).join("\n")}`);
    process.exit(1);
  }
  console.log(`\nAll ${Object.keys(catalogs).length} catalogs and the desktop app's strings check out.`);
}

// No top-level await: the specs import this file through require().
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
