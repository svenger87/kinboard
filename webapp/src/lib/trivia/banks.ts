/**
 * The trivia question banks, one per language that has one, and the one
 * rule that chooses between them. Both places that show questions — the
 * screensaver's trivia card (through /api/trivia) and the Trivia game —
 * resolve through here, so they can never disagree about which bank a
 * family is playing.
 *
 * Adding a language is a data job, not a code change: pack the bank as
 * `bank.<code>.json` in this folder (same packed shape as the English
 * bank, its own category names in `cats`, its source credited in
 * NOTICE.md) and add one entry to BANKS below. The Settings picker, the
 * resolver and both consumers pick it up from the registry.
 */

export interface TriviaBank {
  cats: string[];
  /** [category, difficulty, question, correct, wrong, wrong, wrong] */
  qs: [number, number, string, string, string, string, string][];
}

/**
 * Where a bank comes from. The banks are CC BY-SA, so the source is
 * credited wherever a question shows: the card and the game both take
 * this entry for the bank they actually served, never a fixed name.
 */
export interface TriviaBankSource {
  name: string;
  url: string;
  licence: string;
}

interface TriviaBankEntry {
  source: TriviaBankSource;
  load: () => Promise<TriviaBank>;
}

const BANKS = {
  en: {
    source: { name: "Open Trivia Database", url: "opentdb.com", licence: "CC BY-SA 4.0" },
    load: async () => {
      const mod = (await import("./bank.json")) as { default?: unknown };
      return (mod.default ?? mod) as TriviaBank;
    },
  },
  fr: {
    source: { name: "OpenQuizzDB", url: "openquizzdb.org", licence: "CC BY-SA 4.0" },
    load: async () => {
      const mod = (await import("./bank.fr.json")) as { default?: unknown };
      return (mod.default ?? mod) as TriviaBank;
    },
  },
} as const satisfies Record<string, TriviaBankEntry>;

export type TriviaBankLanguage = keyof typeof BANKS;

/** The bank the questions fall back to when nothing better applies. */
export const DEFAULT_TRIVIA_BANK_LANGUAGE: TriviaBankLanguage = "en";

/**
 * Every language with a bank, in registry order (the default first) —
 * what Settings offers beside Automatic. Derived from BANKS, never a
 * second list kept in step by hand.
 */
export const TRIVIA_BANK_LANGUAGES = Object.keys(BANKS) as TriviaBankLanguage[];

export function isTriviaBankLanguage(value: unknown): value is TriviaBankLanguage {
  return typeof value === "string" && (TRIVIA_BANK_LANGUAGES as readonly string[]).includes(value);
}

export function triviaBankSource(language: TriviaBankLanguage): TriviaBankSource {
  return BANKS[language].source;
}

const loadedBanks = new Map<TriviaBankLanguage, Promise<TriviaBank>>();

/**
 * A bank's questions, loaded on demand — a screen downloads only the
 * bank it plays, as the Words game does with its word lists — and kept
 * once loaded: the bank never changes at runtime.
 */
export function loadTriviaBank(language: TriviaBankLanguage): Promise<TriviaBank> {
  let bank = loadedBanks.get(language);
  if (!bank) {
    bank = BANKS[language].load();
    loadedBanks.set(language, bank);
  }
  return bank;
}

/** The family's trivia-language choice as Settings stores it. */
export type TriviaLanguageSetting = "auto" | TriviaBankLanguage;

/**
 * A stored trivia-language value, read strictly: "auto", or the code of
 * a bank the app ships. Anything else — absent, a language whose bank
 * has since gone, a value from before this setting existed — reads as
 * "auto", so a stale value can never strand a family on a bank that
 * isn't there.
 */
export function parseTriviaLanguageSetting(value: unknown): TriviaLanguageSetting {
  if (value === "auto") return "auto";
  return isTriviaBankLanguage(value) ? value : "auto";
}

/**
 * The one resolution rule, shared by the card and the game: an explicit
 * choice in Settings wins; on Automatic the bank follows the request's
 * negotiated locale (the board's language); a language with no bank
 * gets the English one — the behaviour every board had before banks
 * could be picked at all.
 */
export function resolveTriviaBankLanguage(
  setting: unknown,
  negotiatedLocale: string | null | undefined,
): TriviaBankLanguage {
  const parsed = parseTriviaLanguageSetting(setting);
  if (parsed !== "auto") return parsed;
  const base = (negotiatedLocale ?? "").toLowerCase().split(/[-_]/)[0];
  return isTriviaBankLanguage(base) ? base : DEFAULT_TRIVIA_BANK_LANGUAGE;
}
