import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { catalogueKeys, keyUses, keyUsesUnder, type Catalogue } from "./helpers/translation-keys";

/**
 * The reverse of translation-keys-resolve.spec.ts: every key in the
 * catalogue is asked for somewhere. 85 keys in each of the four languages
 * had stayed behind after the screens that showed them changed (Home
 * Assistant's old empty dashboards, the Tesla widget's settings, pocket
 * money's old reward-mode switch…), so translators kept translating text no
 * one could see.
 *
 * A key counts as used when the code names it by a literal, when a dynamic
 * key's literal start (`species.${id}`) covers it, when its last part
 * appears as a word anywhere in src (a key picked from a list,
 * `t(entry.labelKey)`), or when it belongs to one of the families below,
 * which are put together in ways no scan can follow. The last-part rule is
 * deliberately loose: this check may miss a dead key, it must never call a
 * live one dead.
 */

const WEBAPP = resolve(__dirname, "..");
const SRC = join(WEBAPP, "src");
const en = JSON.parse(readFileSync(join(WEBAPP, "messages", "en.json"), "utf8")) as Catalogue;

/** Families whose keys are built where the scan cannot see, each with where. */
const COMPUTED_FAMILIES: Record<string, string> = {
  // lib/settings-search/registry.ts: kw(id) builds `settingsSearch.keywords.${id}` and the search reads it later.
  "settingsSearch.keywords.": "settings search synonyms, one per entry id",
  // lib/home/action-requests.ts: each handler describes its request with a translator it is handed.
  "assistantActions.kinds.": "the assistant's action descriptions",
  // The timetable's weekday names. Nothing reads them today (the timetable
  // writes weekdays with Intl); kept until that page's labels are settled.
  "settings.schedule.day_": "timetable weekday names",
};

function sourceText(dir: string): string {
  let text = "";
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) text += sourceText(p);
    else if (/\.(tsx?|json)$/.test(e.name)) text += readFileSync(p, "utf8") + "\n";
  }
  return text;
}

function unusedKeys(catalogue: Catalogue, uses: ReturnType<typeof keyUses>, text: string): string[] {
  const statics = new Set(uses.filter((u) => u.prefix === undefined).map((u) => u.key));
  const starts = [...new Set(uses.flatMap((u) => (u.prefix === undefined ? [] : [u.prefix])))];
  const families = Object.keys(COMPUTED_FAMILIES);
  const words = new Set(text.match(/[\w-]+/g) ?? []);
  return [...catalogueKeys(catalogue).leaves].filter(
    (k) =>
      !statics.has(k) &&
      !starts.some((p) => k.startsWith(p)) &&
      !families.some((p) => k.startsWith(p)) &&
      // `_note` and the like are notes to translators, not strings.
      !k.split(".").pop()!.startsWith("_") &&
      !words.has(k.split(".").pop()!),
  );
}

test("the check finds a key nothing asks for, and not one the code builds", () => {
  const catalogue = { a: { used: "x", built: { one: "y" }, gone: "z" } } as Catalogue;
  const uses = keyUses('const t = useTranslations("a");\nt("used");\nt(`built.${id}` as never);');
  expect(unusedKeys(catalogue, uses, "")).toEqual(["a.gone"]);
  // picked from a list: its last part is a word in the code
  expect(unusedKeys(catalogue, uses, 'const KEYS = ["gone"];')).toEqual([]);
});

test("every key in the English catalogue is used", () => {
  const uses = keyUsesUnder(SRC, WEBAPP);
  expect(uses.length).toBeGreaterThan(3000);
  expect(unusedKeys(en, uses, sourceText(SRC))).toEqual([]);
});
