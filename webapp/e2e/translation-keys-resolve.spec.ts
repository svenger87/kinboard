import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { keyUses, keyUsesUnder, unresolved, type Catalogue } from "./helpers/translation-keys";

/**
 * Every translation key the code names by a literal exists in the catalogue.
 *
 * next-intl renders a missing key as the key: the vehicle edit page's button
 * read "settings.vehicles.saving" while saving, and a failed save toasted
 * "settings.vehicles.saveError". i18n:check compares the four catalogues
 * with each other, so a key that is in none of them passed it. English is
 * checked here; i18n:check keeps the other three level with it.
 */

const WEBAPP = resolve(__dirname, "..");
const en = JSON.parse(readFileSync(join(WEBAPP, "messages", "en.json"), "utf8")) as Catalogue;
const uses = keyUsesUnder(join(WEBAPP, "src"), WEBAPP);

const show = (list: { file: string; line: number; key: string }[]) => list.map((u) => `${u.file}:${u.line} ${u.key}`);

test("every literal key used in src/ is in the English catalogue", () => {
  const statics = uses.filter((u) => u.prefix === undefined);
  // The scan has to find the app's keys at all, or the check below is empty.
  expect(statics.length).toBeGreaterThan(3000);
  expect(show(unresolved(statics, en))).toEqual([]);
});

test("every dynamic key's literal start matches some key in the English catalogue", () => {
  const dynamic = uses.filter((u) => u.prefix !== undefined);
  expect(dynamic.length).toBeGreaterThan(50);
  expect(show(unresolved(dynamic, en))).toEqual([]);
});

test("a key removed from the catalogue is reported where it is used", () => {
  const broken = structuredClone(en) as { settings: { vehicles: Record<string, unknown> } };
  delete broken.settings.vehicles.saving;
  const missing = show(unresolved(uses, broken as unknown as Catalogue));
  expect(missing.some((m) => m.startsWith("src/app/settings/vehicles/[id]/page.tsx:") && m.endsWith(" settings.vehicles.saving"))).toBe(true);
});

test("a dynamic key whose start names nothing is reported", () => {
  const found = keyUses('const t = useTranslations("settings");\nt(`nowhere.${id}`);\nt(`vehicles.${id}`);');
  expect(unresolved(found, en).map((u) => u.key)).toEqual(["settings.nowhere.${id}"]);
});

test("the scanner follows each translator to its own namespace", () => {
  const source = [
    'const t = useTranslations("a");',
    'const tCommon = useTranslations("common");',
    'const s = await getTranslations({ locale, namespace: "b.c" });',
    'const root = useTranslations();',
    "t('one'); tCommon(\"two\", { n: 1 }); s.rich(\"three\", {}); root(\"x.four\"); t.raw(\"five\");",
    't.has("asked"); not_t("ignored"); obj.t("ignored");',
    "// t(\"in.a.comment\")",
    "const dyn = useTranslations(namespace);",
    'dyn("unknowable");',
  ].join("\n");
  expect(keyUses(source).map((u) => u.key).sort()).toEqual(["a.five", "a.one", "b.c.three", "common.two", "x.four"]);
});

test("a name bound twice in one file reads the namespace bound last before the call", () => {
  const source = [
    "function A() {",
    '  const t = useTranslations("first");',
    '  return t("x");',
    "}",
    "function B() {",
    '  const t = useTranslations("second");',
    '  return t("y");',
    "}",
  ].join("\n");
  expect(keyUses(source).map((u) => u.key)).toEqual(["first.x", "second.y"]);
});
