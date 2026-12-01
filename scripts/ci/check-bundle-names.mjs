#!/usr/bin/env node
// The product's old name in what a household is shown.
//
// After `npm run build` (in webapp/), every "Kinboard" left in the built app,
// the browser's chunks (.next/static) and what the server renders and sends
// (.next/server: server components, routes, the message files next-intl
// serves), must be one of the kinds below; anything else is a string someone
// reads that still says Kinboard, and fails this check.
//
// Kept on purpose:
//   - the one note about the rename itself: settings.legacyImage.title,
//     "Kinboard is now called Tiedenwerk", in each language;
//   - identifiers nobody reads: the message key onlyInKinboard, the calendar
//     feed's PRODID (calendar apps key on it), the CJK font face's name, the
//     MCP server factory's name;
//   - User-Agent headers: how the app introduces itself to the services it
//     calls. They change on launch day with the links they carry
//     (launch/url-sweep, "introduce the app as Tiedenwerk"), not before.
//
// Usage: node scripts/ci/check-bundle-names.mjs [<.next dir>]   (default webapp/.next)
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const dir = resolve(process.argv[2] ?? join(root, "webapp", ".next"));

/** Each kept kind: a pattern whose match contains the name, and why. An occurrence is kept only inside such a match. */
const KEPT = [
  [/"title":\s*"Kinboard [^"]*Tiedenwerk"|title:"Kinboard [^"]*Tiedenwerk"/g, "the rename note (settings.legacyImage.title)"],
  [/onlyInKinboard/g, "a message key"],
  [/PRODID:-\/\/Kinboard\/\/Calendar\/\/EN/g, "the calendar feed's PRODID"],
  [/Kinboard CJK System/g, "the CJK font face's name"],
  [/createKinboardMcpServer/g, "a function name"],
  // User-Agents: the header's value, or one of the strings the app builds it from.
  [/"User-Agent":\s*"[^"]*Kinboard[^"]*"/g, "a User-Agent (launch day)"],
  [/"Kinboard\/[^"\s]+[^"]*"/g, "a User-Agent (launch day)"],
  [/"Kinboard \(\+https:\/\/[^"]*"/g, "a User-Agent (launch day)"],
  [/"Mozilla\/5\.0 \((?:compatible; )?Kinboard[^"]*"/g, "a User-Agent (launch day)"],
  [/`Kinboard\/\$\{[a-z]+\} \(\+https:\/\/github\.com\/svenger87\/tiedenwerk\)`/g, "a User-Agent (launch day)"],
];

function* files(d) {
  for (const name of readdirSync(d)) {
    const p = join(d, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (name === "cache") continue;
      yield* files(p);
    } else if (/\.(js|json|html|rsc|body)$/.test(name)) {
      yield p;
    }
  }
}

let kept = 0;
const found = [];
for (const sub of ["static", "server"]) {
  let base;
  try {
    base = join(dir, sub);
    statSync(base);
  } catch {
    console.error(`check-bundle-names: no ${join(dir, sub)}; run \`npm run build\` in webapp/ first`);
    process.exit(2);
  }
  for (const f of files(base)) {
    const text = readFileSync(f, "utf8");
    const spans = KEPT.flatMap(([re]) => [...text.matchAll(re)].map((k) => [k.index, k.index + k[0].length]));
    for (const m of text.matchAll(/Kinboard/g)) {
      if (spans.some(([a, z]) => m.index >= a && m.index < z)) {
        kept++;
        continue;
      }
      const around = text.slice(Math.max(0, m.index - 60), m.index + 60);
      found.push(`${relative(dir, f)}: …${around.replace(/\s+/g, " ")}…`);
    }
  }
}
for (const line of [...new Set(found)]) console.log(`OLD NAME  ${line}`);
console.log(`check-bundle-names: ${kept} kept on purpose, ${found.length} not`);
process.exit(found.length ? 1 : 0);
