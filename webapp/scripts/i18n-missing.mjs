#!/usr/bin/env node
/**
 * What a language still lacks, for translators (RFC-015 §4.7).
 *
 *   npm run i18n:missing -- fr          the keys fr.json lacks, with the English text
 *   npm run i18n:missing -- fr --json   the same as a nested JSON object, ready
 *                                       to translate and merge into fr.json
 *   npm run i18n:missing                a count per language
 *
 * A language that isn't in messages/ yet is compared against an empty
 * catalog, so `npm run i18n:missing -- nl --json > nl.json` is a starting point
 * for a new one. Exits 0 either way: this lists, scripts/check-i18n.mjs judges.
 * --messages <dir> points it at another folder (for the tests).
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { flatten } from "./check-i18n.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
const dirIndex = args.indexOf("--messages");
const messagesDir = dirIndex >= 0 ? resolve(args[dirIndex + 1]) : join(HERE, "..", "messages");
const asJson = args.includes("--json");
const codes = args.filter((a, i) => !a.startsWith("--") && !(dirIndex >= 0 && i === dirIndex + 1));

const read = (code) => {
  const file = join(messagesDir, `${code}.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
};
const en = flatten(read("en"));

function missing(code) {
  const have = flatten(read(code));
  return [...en].filter(([key]) => {
    const value = have.get(key);
    return typeof value !== "string" || value.trim() === "";
  });
}

if (!codes.length) {
  const all = readdirSync(messagesDir).filter((f) => f.endsWith(".json")).map((f) => basename(f, ".json")).filter((c) => c !== "en").sort();
  for (const code of all) {
    const n = missing(code).length;
    console.log(`${code}: ${n ? `${n} of ${en.size} keys missing` : `complete (${en.size} keys)`}`);
  }
  process.exit(0);
}

for (const code of codes) {
  const rows = missing(code);
  if (asJson) {
    const out = {};
    for (const [key, value] of rows) {
      const parts = key.split(".");
      let node = out;
      for (const part of parts.slice(0, -1)) node = node[part] ??= {};
      node[parts.at(-1)] = value;
    }
    console.log(JSON.stringify(out, null, 2));
  } else if (!rows.length) {
    console.log(`${code}: complete, nothing missing (${en.size} keys).`);
  } else {
    console.log(`${code}: ${rows.length} of ${en.size} keys missing. Key, then the English text:\n`);
    for (const [key, value] of rows) console.log(`${key}\t${value}`);
  }
}
