import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import {
  DEFAULT_TRIVIA_BANK_LANGUAGE,
  TRIVIA_BANK_LANGUAGES,
  isTriviaBankLanguage,
  parseTriviaLanguageSetting,
  resolveTriviaBankLanguage,
  triviaBankSource,
} from "../src/lib/trivia/banks";

/**
 * The trivia questions follow the family's language (#654, step 3):
 * the banks sit in one registry (lib/trivia/banks.ts), Settings ->
 * Screensaver carries the choice, and the one resolver serves the
 * /api/trivia route (the screensaver card) and the Trivia game alike.
 * These specs pin the registry, the stored value's parse and the
 * resolution precedence, and guard the wiring in the route, the card,
 * the game and the settings page.
 */

const route = readFileSync("src/app/api/trivia/route.ts", "utf8");
const card = readFileSync("src/components/screensaver-trivia.tsx", "utf8");
const game = readFileSync("src/plugins/games/trivia/TriviaGame.tsx", "utf8");
const settingsPage = readFileSync("src/app/settings/screensaver/page.tsx", "utf8");
const screensaverTypes = readFileSync("src/types/screensaver.ts", "utf8");
const searchRegistry = readFileSync("src/lib/settings-search/registry.ts", "utf8");
const notice = readFileSync("src/lib/trivia/NOTICE.md", "utf8");

test("the registry lists exactly the banks the app ships, English first", () => {
  expect(TRIVIA_BANK_LANGUAGES).toEqual(["en", "fr"]);
  expect(DEFAULT_TRIVIA_BANK_LANGUAGE).toBe("en");
  expect(isTriviaBankLanguage("en")).toBe(true);
  expect(isTriviaBankLanguage("fr")).toBe(true);
  // Languages the app speaks but has no bank for are not bank languages.
  expect(isTriviaBankLanguage("de")).toBe(false);
  expect(isTriviaBankLanguage("zh")).toBe(false);
  expect(isTriviaBankLanguage("auto")).toBe(false);
  expect(isTriviaBankLanguage(undefined)).toBe(false);
});

test("every registered bank's file parses, with its own category names", () => {
  // The banks are read from their files here, as the choices spec reads
  // them: the registry's loaders are dynamic imports for the app's
  // bundler, which this runner loads differently. The wiring is pinned
  // below instead — each loader points at the file checked here.
  const en = JSON.parse(readFileSync("src/lib/trivia/bank.json", "utf8")) as {
    cats: string[];
    qs: unknown[];
  };
  expect(en.qs.length).toBeGreaterThan(4000);
  expect(en.cats).toContain("Animals");
  const fr = JSON.parse(readFileSync("src/lib/trivia/bank.fr.json", "utf8")) as {
    cats: string[];
    qs: unknown[];
  };
  expect(fr.qs.length).toBeGreaterThan(4000);
  expect(fr.cats).toContain("Géographie");
  expect(fr.cats).not.toContain("Animals");
  const banksSource = readFileSync("src/lib/trivia/banks.ts", "utf8");
  expect(banksSource).toContain('import("./bank.json")');
  expect(banksSource).toContain('import("./bank.fr.json")');
});

test("each bank names its source for the credit line", () => {
  expect(triviaBankSource("en")).toEqual({
    name: "Open Trivia Database",
    url: "opentdb.com",
    licence: "CC BY-SA 4.0",
  });
  expect(triviaBankSource("fr")).toEqual({
    name: "OpenQuizzDB",
    url: "openquizzdb.org",
    licence: "CC BY-SA 4.0",
  });
});

test("a stored trivia language reads strictly: a bank's code or auto", () => {
  expect(parseTriviaLanguageSetting(undefined)).toBe("auto");
  expect(parseTriviaLanguageSetting(null)).toBe("auto");
  expect(parseTriviaLanguageSetting("auto")).toBe("auto");
  expect(parseTriviaLanguageSetting("en")).toBe("en");
  expect(parseTriviaLanguageSetting("fr")).toBe("fr");
  // A language with no bank, a stale or a nonsense value: auto, never a crash.
  expect(parseTriviaLanguageSetting("de")).toBe("auto");
  expect(parseTriviaLanguageSetting("FR")).toBe("auto");
  expect(parseTriviaLanguageSetting("")).toBe("auto");
  expect(parseTriviaLanguageSetting(42)).toBe("auto");
  expect(parseTriviaLanguageSetting({ language: "fr" })).toBe("auto");
});

test("resolution: an explicit choice beats the board's language", () => {
  expect(resolveTriviaBankLanguage("fr", "en")).toBe("fr");
  expect(resolveTriviaBankLanguage("en", "fr")).toBe("en");
});

test("resolution: automatic follows the board's language to its bank", () => {
  expect(resolveTriviaBankLanguage("auto", "fr")).toBe("fr");
  expect(resolveTriviaBankLanguage(undefined, "fr")).toBe("fr");
  expect(resolveTriviaBankLanguage("auto", "en")).toBe("en");
  // A regional tag still finds its language's bank.
  expect(resolveTriviaBankLanguage("auto", "fr-CA")).toBe("fr");
});

test("resolution: a language with no bank falls back to English", () => {
  expect(resolveTriviaBankLanguage("auto", "de")).toBe("en");
  expect(resolveTriviaBankLanguage("auto", "zh")).toBe("en");
  expect(resolveTriviaBankLanguage("auto", null)).toBe("en");
  expect(resolveTriviaBankLanguage("auto", undefined)).toBe("en");
  // An invalid stored value behaves as auto, so it lands here too.
  expect(resolveTriviaBankLanguage("klingon", "fr")).toBe("fr");
  expect(resolveTriviaBankLanguage("klingon", "de")).toBe("en");
});

test("the API route resolves the family's bank and names its source", () => {
  // The family comes from the session, never from the query string.
  expect(route).toContain("requireSession");
  expect(route).toContain("auth.session.familyId");
  expect(route).toContain("SETTINGS_KEYS.screensaver");
  expect(route).toContain("negotiateLocale(");
  expect(route).toContain("resolveTriviaBankLanguage(settings?.triviaLanguage, locale)");
  expect(route).toContain("loadTriviaBank(language)");
  // The bank's source travels with the questions, for the credit line.
  expect(route).toContain("source: triviaBankSource(language)");
});

test("the card credits the bank its batch came from", () => {
  expect(card).toContain("setSource(data.source");
  expect(card).toContain('t("triviaCredit", {');
  expect(card).toContain("credit.name");
});

test("the game resolves and loads the same bank as the card", () => {
  expect(game).toContain("useLocale()");
  expect(game).toContain("useScreensaverSettings()");
  expect(game).toContain("resolveTriviaBankLanguage(settings.triviaLanguage, locale)");
  expect(game).toContain("loadTriviaBank(language)");
  expect(game).toContain('t("credit", {');
  // No private copy of a bank, and no static bank import left.
  expect(game).not.toContain("bank.json");
  expect(game).not.toContain("bank.fr.json");
});

test("the setting lives on the Screensaver settings, with its picker", () => {
  expect(screensaverTypes).toContain("triviaLanguage?: string");
  expect(settingsPage).toContain('data-setting="trivia-language"');
  expect(settingsPage).toContain("parseTriviaLanguageSetting(settings.triviaLanguage)");
  expect(settingsPage).toContain("triviaLanguage: value");
  // The picker's languages come from the registry, not a written-out list.
  expect(settingsPage).toContain("TRIVIA_BANK_LANGUAGES.map");
  // Settings search finds the row by its own anchor.
  expect(searchRegistry).toContain('anchor: "trivia-language"');
  expect(searchRegistry).toContain("settings.screensaver.triviaLanguageLabel");
});

test("the picker is labelled in every language the app ships", () => {
  for (const locale of ["en", "de", "fr", "zh"]) {
    const messages = JSON.parse(readFileSync(`messages/${locale}.json`, "utf8")) as {
      settings: { screensaver: Record<string, string> };
    };
    const ss = messages.settings.screensaver;
    expect(ss.triviaLanguageLabel.length).toBeGreaterThan(0);
    expect(ss.triviaLanguageDescription.length).toBeGreaterThan(0);
    expect(ss.triviaLanguageAuto.length).toBeGreaterThan(0);
  }
});

test("the credit lines name the served bank, not a fixed one", () => {
  for (const locale of ["en", "de", "fr", "zh"]) {
    const messages = JSON.parse(readFileSync(`messages/${locale}.json`, "utf8")) as {
      components: { screensaver: { triviaCredit: string } };
      games: { trivia: { credit: string } };
    };
    for (const line of [messages.components.screensaver.triviaCredit, messages.games.trivia.credit]) {
      expect(line).toContain("{source}");
      expect(line).toContain("{url}");
      expect(line).toContain("{licence}");
      expect(line).not.toContain("Open Trivia Database");
    }
  }
});

test("the NOTICE no longer says the French bank is unread", () => {
  expect(notice).not.toContain("Neither the screensaver card");
  expect(notice).toContain("banks.ts");
});
