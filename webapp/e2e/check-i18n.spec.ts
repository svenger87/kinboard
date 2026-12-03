import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * scripts/check-i18n.mjs, the translation checker CI's "i18n bundles" job
 * runs (RFC-015 §4.4). Every case copies the real catalogs, breaks one thing
 * the way a translator or a careless edit would, runs the script as CI does
 * and reads its exit status and output. The first case is the real tree: it
 * has to pass, or every other case proves nothing.
 */

const WEBAPP = resolve(__dirname, "..");
const SCRIPT = join(WEBAPP, "scripts", "check-i18n.mjs");
const MISSING = join(WEBAPP, "scripts", "i18n-missing.mjs");
const REGISTRY = join(WEBAPP, "src", "i18n", "locales.ts");
const DESKTOP = join(WEBAPP, "..", "desktop", "ui", "i18n.js");

type Catalog = Record<string, unknown>;
type Sabotage = (catalogs: Record<string, Catalog>, dir: string) => void;

function run(script: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", script, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

/** Copy messages/ (and optionally the registry and the desktop table), break it, check it. */
function check(sabotage: Sabotage = () => {}, opts: { registry?: (src: string) => string; desktop?: (src: string) => string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "i18n-check-"));
  try {
    const messages = join(dir, "messages");
    cpSync(join(WEBAPP, "messages"), messages, { recursive: true });
    const catalogs: Record<string, Catalog> = {};
    for (const code of ["en", "de", "fr", "zh"]) catalogs[code] = JSON.parse(readFileSync(join(messages, `${code}.json`), "utf8"));
    sabotage(catalogs, messages);
    for (const [code, catalog] of Object.entries(catalogs)) writeFileSync(join(messages, `${code}.json`), JSON.stringify(catalog, null, 2));

    const registry = join(dir, "locales.ts");
    writeFileSync(registry, (opts.registry ?? ((s) => s))(readFileSync(REGISTRY, "utf8")));
    const desktop = join(dir, "i18n.js");
    writeFileSync(desktop, (opts.desktop ?? ((s) => s))(readFileSync(DESKTOP, "utf8")));
    const summary = join(dir, "summary.md");
    writeFileSync(summary, "");

    const r = run(SCRIPT, ["--messages", messages, "--registry", registry, "--desktop", desktop], { GITHUB_STEP_SUMMARY: summary });
    return { ...r, summary: readFileSync(summary, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const settings = (c: Catalog) => c.settings as Record<string, Record<string, Record<string, string>>>;

test("the real catalogs pass, and the job summary gets a coverage table", () => {
  const r = check();
  expect(r.out).toContain("check out");
  expect(r.code).toBe(0);
  expect(r.summary).toContain("| zh | maintained |");
  expect(r.summary).toContain("No problems.");
});

test("a key missing from a maintained language fails", () => {
  const r = check((c) => {
    delete (c.fr.common as Record<string, string>).cancel;
  });
  expect(r.code).toBe(1);
  expect(r.out).toContain("fr.json common.cancel: is missing");
});

test("a placeholder renamed in a translation fails", () => {
  const r = check((c) => {
    // en: "Wind {value} {unit} {direction}"
    (c.fr.weather as Record<string, string>).windDirectionLabel = "Vent {valeur} {unit} {direction}";
  });
  expect(r.code).toBe(1);
  expect(r.out).toMatch(/fr\.json weather\.windDirectionLabel: placeholders differ from en: en has direction, unit, value, fr has direction, unit, valeur/);
});

test("a placeholder dropped from a translation fails", () => {
  const r = check((c) => {
    (c.zh.weather as Record<string, string>).windDirectionLabel = "风";
  });
  expect(r.code).toBe(1);
  expect(r.out).toContain("zh.json weather.windDirectionLabel: placeholders differ");
});

test("a rich-text tag renamed in a translation fails", () => {
  const r = check((c) => {
    const lang = settings(c.de).language as unknown as Record<string, string>;
    lang.holidaysMoved = lang.holidaysMoved.replace(/<link>/, "<a>").replace(/<\/link>/, "</a>");
  });
  expect(r.code).toBe(1);
  expect(r.out).toContain("de.json settings.language.holidaysMoved: placeholders differ");
});

test("broken ICU fails, in English as in a translation", () => {
  const r = check((c) => {
    (c.en.common as Record<string, string>).newEntriesAria = "{count, plural, one {# new entry} other {# new entries}";
    (c.de.common as Record<string, string>).cancel = "Abbrechen {";
  });
  expect(r.code).toBe(1);
  expect(r.out).toContain("en.json common.newEntriesAria: does not parse as ICU");
  expect(r.out).toContain("de.json common.cancel: does not parse as ICU");
});

test("a plural without `other` fails", () => {
  const r = check((c) => {
    (c.de.common as Record<string, string>).newEntriesAria = "{count, plural, one {# neuer Eintrag} =2 {zwei}}";
  });
  expect(r.code).toBe(1);
  expect(r.out).toMatch(/de\.json common\.newEntriesAria: does not parse as ICU: MISSING_OTHER_CLAUSE|plural \{count\} has no "other"/);
});

test("a plural lacking a category the language needs fails for a maintained language", () => {
  const r = check((c) => {
    (c.de.common as Record<string, string>).newEntriesAria = "{count, plural, other {# neue Einträge}}";
  });
  expect(r.code).toBe(1);
  expect(r.out).toContain("de.json common.newEntriesAria: plural {count} lacks one, which de needs");
});

test("Chinese needs only `other`; `=1` covers `one` where `one` means 1", () => {
  const r = check((c) => {
    (c.zh.common as Record<string, string>).newEntriesAria = "{count, plural, other {# 个新条目}}";
    (c.de.common as Record<string, string>).newEntriesAria = "{count, plural, =1 {ein neuer Eintrag} other {# neue Einträge}}";
  });
  expect(r.out).not.toContain("newEntriesAria");
  expect(r.code).toBe(0);
});

test("a key that English doesn't have fails, and so does an empty value", () => {
  const r = check((c) => {
    (c.zh.common as Record<string, string>).cancle = "取消";
    (c.fr.common as Record<string, string>).save = "  ";
  });
  expect(r.code).toBe(1);
  expect(r.out).toContain("zh.json common.cancle: is not in en.json");
  expect(r.out).toContain("fr.json common.save: is empty");
});

test("invalid JSON fails", () => {
  const r = check((c, dir) => {
    delete c.fr; // written by hand below instead
    writeFileSync(join(dir, "fr.json"), '{ "common": { "cancel": "Annuler", } }');
  });
  expect(r.code).toBe(1);
  expect(r.out).toContain("fr.json: is not valid JSON");
});

test("a catalog without a registry entry fails, and so does an entry without a catalog", () => {
  const extra = check((c) => {
    c.nl = { common: { cancel: "Annuleren" } };
  });
  expect(extra.code).toBe(1);
  expect(extra.out).toContain("messages/nl.json has no entry in src/i18n/locales.ts");

  const gone = check((c, dir) => {
    delete c.zh;
    rmSync(join(dir, "zh.json"));
  });
  expect(gone.code).toBe(1);
  expect(gone.out).toContain("the registry lists zh, but messages/zh.json is missing");
});

test("a community language may be partial: its coverage is reported, not failed", () => {
  const r = check(
    (c) => {
      c.nl = { common: { cancel: "Annuleren", newEntriesAria: "{count, plural, other {# nieuwe items}}" } };
    },
    {
      registry: (src) =>
        src.replace(
          /(\{ code: "zh",[^\n]*\n)/,
          '$1  { code: "nl", label: "NL", native: "Nederlands", bcp47: "nl-NL", status: "community", dir: "ltr" },\n',
        ),
      desktop: (src) => src.replace(/\n {4}zh: \{/, "\n    nl: { cancel: 'Annuleren' },\n    zh: {"),
    },
  );
  // The desktop table for nl is partial, which the desktop check reports; the catalog itself passes.
  expect(r.out).toMatch(/nl \(community\): 2\/\d+ keys/);
  expect(r.out).toContain("Reported, not failing");
  expect(r.out).toContain("nl.json common.newEntriesAria: plural {count} lacks one, which nl needs");
  expect(r.summary).toContain("| nl | community |");
  expect(r.out).not.toMatch(/nl\.json [^\n]*is missing/);
});

test("the desktop app must speak every registry language, with English's placeholders", () => {
  const dropped = check(undefined, {
    desktop: (src) => src.replace("Auf diesem Server läuft Version {detail}.", "Auf diesem Server läuft eine alte Version."),
  });
  expect(dropped.code).toBe(1);
  expect(dropped.out).toContain("desktop/ui/i18n.js de err.too-old: placeholders differ from en: en has detail, de has none");

  const noChinese = check(undefined, { desktop: (src) => src.replace(/\n {4}zh: \{/, "\n    zz: {") });
  expect(noChinese.code).toBe(1);
  expect(noChinese.out).toContain("desktop/ui/i18n.js zh: the registry lists this language, the desktop app has no strings for it");
});

test("i18n:missing lists what a language lacks, with the English text", () => {
  const dir = mkdtempSync(join(tmpdir(), "i18n-missing-"));
  try {
    cpSync(join(WEBAPP, "messages"), dir, { recursive: true });
    const fr = JSON.parse(readFileSync(join(dir, "fr.json"), "utf8"));
    delete fr.common.cancel;
    fr.common.save = "";
    writeFileSync(join(dir, "fr.json"), JSON.stringify(fr));

    const counts = run(MISSING, ["--messages", dir]);
    expect(counts.code).toBe(0);
    expect(counts.out).toMatch(/fr: 2 of \d+ keys missing/);
    expect(counts.out).toMatch(/de: complete/);

    const listed = run(MISSING, ["fr", "--messages", dir]);
    expect(listed.out).toContain("common.cancel\tCancel");
    expect(listed.out).toContain("common.save\tSave");

    const asJson = run(MISSING, ["--messages", dir, "fr", "--json"]);
    expect(JSON.parse(asJson.out)).toEqual({ common: { cancel: "Cancel", save: "Save" } });

    const fresh = run(MISSING, ["nl", "--messages", dir]);
    expect(fresh.out).toMatch(/nl: (\d+) of \1 keys missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
