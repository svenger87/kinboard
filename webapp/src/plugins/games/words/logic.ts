/**
 * The word game's rules, kept apart from the component so the specs can
 * play them directly (words-logic.spec.ts).
 *
 * One game, four languages: English, German and French guess a five-letter
 * word on a keyboard; Chinese guesses a four-character idiom (chengyu),
 * typed with the device's own Chinese input. Either way every guess is
 * scored cell by cell — right place, elsewhere in the answer, or not in it.
 */

export type WordLang = "en" | "de" | "fr" | "zh";
export const WORD_LANGS: readonly WordLang[] = ["en", "de", "fr", "zh"];

/** 2 = right cell, 1 = in the answer elsewhere, 0 = not in the answer. */
export type Score = 0 | 1 | 2;

export interface LangRules {
  /** Cells per guess. */
  length: number;
  /** Guesses per game. Idioms are harder to hit from nothing; they get more. */
  tries: number;
  /** On-screen keyboard rows; absent where the device's own input is used. */
  keyboard?: readonly string[];
}

export const RULES: Record<WordLang, LangRules> = {
  en: { length: 5, tries: 6, keyboard: ["qwertyuiop", "asdfghjkl", "zxcvbnm"] },
  de: { length: 5, tries: 6, keyboard: ["qwertzuiopü", "asdfghjklöä", "yxcvbnm"] },
  fr: { length: 5, tries: 6, keyboard: ["azertyuiop", "qsdfghjklm", "wxcvbn"] },
  zh: { length: 4, tries: 8 },
};

/** The app's locale decides the language; anything unknown plays English. */
export function wordLangFor(locale: string | undefined): WordLang {
  const base = (locale ?? "").toLowerCase().split(/[-_]/)[0];
  return (WORD_LANGS as readonly string[]).includes(base) ? (base as WordLang) : "en";
}

// CJK Unified Ideographs, Extension A and the compatibility block.
const HAN = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]$/;

/**
 * One typed character as the game's alphabet sees it, or null when it has
 * no place there. Case never matters. French and English ignore accents
 * (é, è, ê and e are one key). German keeps ä, ö and ü as letters of their
 * own, as its keyboard does, and folds every other accent away; ß has no
 * key because the German lists leave out words spelled with it.
 */
export function normaliseChar(ch: string, lang: WordLang): string | null {
  if (lang === "zh") return HAN.test(ch) ? ch : null;
  const lower = ch.toLowerCase();
  if (lang === "de" && (lower === "ä" || lower === "ö" || lower === "ü")) return lower;
  const plain = lower.normalize("NFD").replace(/[\u0300-\u036f]+/g, "");
  return /^[a-z]$/.test(plain) ? plain : null;
}

/** A whole typed word in the game's alphabet; characters with no place are dropped. */
export function normaliseWord(input: string, lang: WordLang): string {
  return Array.from(input.normalize("NFC"))
    .map((ch) => normaliseChar(ch, lang))
    .filter((ch): ch is string => ch !== null)
    .join("");
}

/** A word as its cells (code points, so a Han character is one cell). */
export function cells(word: string): string[] {
  return Array.from(word);
}

/**
 * Two-pass scoring: every exact match first, then "elsewhere" marks limited
 * by how many of that letter the answer still has unmatched — so a guess
 * with two Es against an answer with one gets one mark, never two.
 */
export function scoreGuess(guess: readonly string[], answer: readonly string[]): Score[] {
  const res: Score[] = guess.map(() => 0);
  const left = new Map<string, number>();
  for (let i = 0; i < answer.length; i++) {
    if (guess[i] === answer[i]) res[i] = 2;
    else left.set(answer[i], (left.get(answer[i]) ?? 0) + 1);
  }
  for (let i = 0; i < guess.length; i++) {
    if (res[i] === 2) continue;
    const n = left.get(guess[i]) ?? 0;
    if (n > 0) {
      res[i] = 1;
      left.set(guess[i], n - 1);
    }
  }
  return res;
}

/** What the keyboard shows for each letter: the best thing learnt about it so far. */
export function mergeKeyState(
  prev: Readonly<Record<string, Score>>,
  guess: readonly string[],
  scores: readonly Score[],
): Record<string, Score> {
  const next = { ...prev };
  guess.forEach((ch, i) => {
    const cur = next[ch];
    if (cur === undefined || scores[i] > cur) next[ch] = scores[i];
  });
  return next;
}

export interface WordData {
  answers: string[];
  allowed: Set<string>;
  /** The answer as written, where it differs from the plain form (French accents). */
  display: Record<string, string>;
  /** Pinyin for each Chinese answer. */
  pinyin: Record<string, string>;
}

export function buildWordData(
  answers: string,
  allowed: string,
  display: Record<string, string> = {},
  pinyin: Record<string, string> = {},
): WordData {
  const answerList = answers.split(" ").filter(Boolean);
  return {
    answers: answerList,
    allowed: new Set([...answerList, ...allowed.split(" ").filter(Boolean)]),
    display,
    pinyin,
  };
}

/** Each language's list loads on its own, so a family downloads only the one it plays. */
export async function loadWordData(lang: WordLang): Promise<WordData> {
  switch (lang) {
    case "de": {
      const m = await import("./data/de");
      return buildWordData(m.ANSWERS, m.ALLOWED);
    }
    case "fr": {
      const m = await import("./data/fr");
      return buildWordData(m.ANSWERS, m.ALLOWED, m.ACCENTED);
    }
    case "zh": {
      const m = await import("./data/zh");
      return buildWordData(m.ANSWERS, m.ALLOWED, {}, m.PINYIN);
    }
    default: {
      const m = await import("./data/en");
      return buildWordData(m.ANSWERS, m.ALLOWED);
    }
  }
}

/** Where each list comes from, for the credit line under the game (see data/<lang>/NOTICE.md). */
export const WORD_SOURCES: Record<WordLang, { name: string; url: string; licence: string }[]> = {
  en: [{ name: "SCOWL (Kevin Atkinson)", url: "http://wordlist.aspell.net/", licence: "SCOWL licence" }],
  de: [
    { name: "Wiktionary", url: "https://en.wiktionary.org/", licence: "CC BY-SA 4.0" },
    { name: "FrequencyWords (Hermit Dave)", url: "https://github.com/hermitdave/FrequencyWords", licence: "CC BY-SA 4.0" },
  ],
  fr: [{ name: "Lexique 3.83", url: "http://www.lexique.org/", licence: "CC BY-SA 4.0" }],
  zh: [
    { name: "CC-CEDICT (MDBG)", url: "https://www.mdbg.net/chinese/dictionary?page=cc-cedict", licence: "CC BY-SA 4.0" },
    { name: "FrequencyWords (Hermit Dave)", url: "https://github.com/hermitdave/FrequencyWords", licence: "CC BY-SA 4.0" },
  ],
};

export interface Stats {
  played: number;
  wins: number;
  streak: number;
  best: number;
}

export const EMPTY_STATS: Stats = { played: 0, wins: 0, streak: 0, best: 0 };

export function recordResult(s: Stats, won: boolean): Stats {
  const streak = won ? s.streak + 1 : 0;
  return {
    played: s.played + 1,
    wins: s.wins + (won ? 1 : 0),
    streak,
    best: Math.max(s.best, streak),
  };
}
