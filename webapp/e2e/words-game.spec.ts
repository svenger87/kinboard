import { test, expect } from "@playwright/test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  RULES,
  WORD_LANGS,
  WORD_SOURCES,
  buildWordData,
  cells,
  mergeKeyState,
  normaliseChar,
  normaliseWord,
  recordResult,
  scoreGuess,
  wordLangFor,
  EMPTY_STATS,
  type WordLang,
} from "../src/plugins/games/words/logic";
import * as en from "../src/plugins/games/words/data/en";
import * as de from "../src/plugins/games/words/data/de";
import * as fr from "../src/plugins/games/words/data/fr";
import * as zh from "../src/plugins/games/words/data/zh";

/**
 * The word game (Games plugin), played against its logic module and its
 * word lists as data — no browser. The lists are generated
 * (webapp/scripts/games-word-lists.py) from openly licensed sources; these
 * checks keep them well-formed and keep the game its own: no other game's
 * name, word list or palette comes back.
 */

const WEBAPP = join(__dirname, "..");
const SRC = join(WEBAPP, "src");
const DATA = join(SRC, "plugins", "games", "words", "data");
const LISTS: Record<WordLang, { ANSWERS: string; ALLOWED: string }> = { en, de, fr, zh };

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

test.describe("word game: typing", () => {
  test("the app's locale picks the language; anything else plays English", () => {
    expect(wordLangFor("de")).toBe("de");
    expect(wordLangFor("fr-CA")).toBe("fr");
    expect(wordLangFor("zh_CN")).toBe("zh");
    expect(wordLangFor("it")).toBe("en");
    expect(wordLangFor(undefined)).toBe("en");
  });

  test("English and French ignore case and accents", () => {
    expect(normaliseChar("É", "fr")).toBe("e");
    expect(normaliseChar("ç", "fr")).toBe("c");
    expect(normaliseChar("ï", "fr")).toBe("i");
    expect(normaliseChar("Q", "en")).toBe("q");
    expect(normaliseChar("é", "en")).toBe("e");
    expect(normaliseWord("Été !", "fr")).toBe("ete");
    expect(normaliseWord("GRÂCE", "fr")).toBe("grace");
  });

  test("German keeps ä, ö and ü as letters of their own and has no ß key", () => {
    expect(normaliseChar("Ä", "de")).toBe("ä");
    expect(normaliseChar("ü", "de")).toBe("ü");
    expect(normaliseChar("é", "de")).toBe("e");
    expect(normaliseChar("ß", "de")).toBeNull();
    // A decomposed umlaut (a + combining diaeresis) is the same letter.
    expect(normaliseWord("ÄRGER", "de")).toBe("ärger");
    // English and French fold the umlaut away instead.
    expect(normaliseChar("ä", "en")).toBe("a");
  });

  test("Chinese takes Han characters only", () => {
    expect(normaliseChar("成", "zh")).toBe("成");
    expect(normaliseChar("a", "zh")).toBeNull();
    expect(normaliseWord("画 龙,点睛!", "zh")).toBe("画龙点睛");
    expect(cells("画龙点睛")).toEqual(["画", "龙", "点", "睛"]);
  });

  test("digits, spaces and punctuation have no place anywhere", () => {
    for (const lang of WORD_LANGS) {
      for (const ch of ["1", " ", "-", "'", "?"]) expect(normaliseChar(ch, lang), `${lang} ${ch}`).toBeNull();
    }
  });
});

test.describe("word game: scoring", () => {
  const score = (g: string, a: string) => scoreGuess(cells(g), cells(a));

  test("right place, elsewhere, not in the word", () => {
    expect(score("crane", "crane")).toEqual([2, 2, 2, 2, 2]);
    expect(score("nacre", "crane")).toEqual([1, 1, 1, 1, 2]);
    expect(score("blimp", "crane")).toEqual([0, 0, 0, 0, 0]);
  });

  test("a repeated letter is marked only as often as the answer has it", () => {
    // One E in the answer: the first E of the guess gets it, the second nothing.
    expect(score("speed", "abide")).toEqual([0, 0, 1, 0, 1]);
    // The exact match is served first, even when it comes later in the guess.
    expect(score("eerie", "there")).toEqual([1, 0, 1, 0, 2]);
    expect(score("lolly", "hello")).toEqual([0, 1, 2, 2, 0]);
    // Two in the answer, two in the guess, neither in place: both marked.
    expect(score("eerie", "geese")).toEqual([1, 2, 0, 0, 2]);
  });

  test("umlauts are letters of their own", () => {
    expect(score("bäume", "baume")).toEqual([2, 0, 2, 2, 2]);
  });

  test("an idiom is scored character by character", () => {
    expect(score("一心一意", "三心二意")).toEqual([0, 2, 0, 2]);
    expect(score("意心一一", "一心一意")).toEqual([1, 2, 2, 1]);
  });

  test("a key never goes back to a weaker colour", () => {
    let keys = mergeKeyState({}, cells("crane"), [2, 0, 1, 0, 0]);
    keys = mergeKeyState(keys, cells("arcen"), [0, 0, 1, 0, 0]);
    expect(keys).toEqual({ c: 2, r: 0, a: 1, n: 0, e: 0 });
  });

  test("streaks", () => {
    let s = recordResult(EMPTY_STATS, true);
    s = recordResult(s, true);
    expect(s).toEqual({ played: 2, wins: 2, streak: 2, best: 2 });
    s = recordResult(s, false);
    expect(s).toEqual({ played: 3, wins: 2, streak: 0, best: 2 });
  });
});

test.describe("word game: the lists", () => {
  for (const lang of WORD_LANGS) {
    test(`${lang}: well-formed, common answers, every answer accepted`, () => {
      const answers = LISTS[lang].ANSWERS.split(" ");
      const extra = LISTS[lang].ALLOWED.split(" ");
      const { length } = RULES[lang];

      expect(answers.length, "enough answers for a long run of games").toBeGreaterThan(800);
      expect(answers.length + extra.length).toBeGreaterThan(4000);
      expect(new Set(answers).size, "no duplicate answers").toBe(answers.length);
      expect(new Set(extra).size, "no duplicate guesses").toBe(extra.length);
      expect(extra.filter((w) => answers.includes(w)), "ALLOWED holds only the extra guesses").toEqual([]);

      for (const w of [...answers, ...extra]) {
        expect(cells(w).length, `${lang} "${w}" length`).toBe(length);
        expect(normaliseWord(w, lang), `${lang} "${w}" in the game's alphabet`).toBe(w);
      }

      // Every answer can be typed on the game's keyboard.
      const keyboard = RULES[lang].keyboard;
      if (keyboard) {
        const keys = new Set(Array.from(keyboard.join("")));
        for (const w of answers) for (const ch of cells(w)) expect(keys.has(ch), `${lang} key ${ch}`).toBe(true);
      }

      // Answers are a subset of what the game accepts.
      const data = buildWordData(LISTS[lang].ANSWERS, LISTS[lang].ALLOWED);
      expect(answers.every((w) => data.allowed.has(w))).toBe(true);
      expect(data.allowed.size).toBe(answers.length + extra.length);
    });
  }

  test("en: plain everyday answers, no plurals", () => {
    const answers = new Set(en.ANSWERS.split(" "));
    for (const w of ["house", "water", "bread", "apple", "music"]) expect(answers.has(w), w).toBe(true);
    for (const w of ["doors", "necks", "cats", "faced"]) expect(answers.has(w), w).toBe(false);
  });

  test("de: answers include umlauts and no ß", () => {
    const answers = de.ANSWERS.split(" ");
    expect(answers.some((w) => /[äöü]/.test(w))).toBe(true);
    expect(answers.join(" ")).not.toContain("ß");
    for (const w of ["katze", "stuhl", "wolke"]) expect(answers, w).toContain(w);
  });

  test("fr: each accented spelling belongs to an answer and folds back to it", () => {
    const answers = new Set(fr.ANSWERS.split(" "));
    expect(Object.keys(fr.ACCENTED).length).toBeGreaterThan(50);
    for (const [plain, accented] of Object.entries(fr.ACCENTED)) {
      expect(answers.has(plain), plain).toBe(true);
      expect(normaliseWord(accented, "fr")).toBe(plain);
      expect(accented).not.toBe(plain);
    }
  });

  test("zh: every answer has its pinyin, four syllables", () => {
    const answers = zh.ANSWERS.split(" ");
    for (const w of answers) {
      expect(zh.PINYIN[w], w).toBeTruthy();
      expect(zh.PINYIN[w].split(" ").length, `${w} ${zh.PINYIN[w]}`).toBeGreaterThanOrEqual(4);
    }
    expect(answers).toContain("一举两得");
  });

  test("each list ships with its source and licence, and the game credits it", () => {
    for (const lang of WORD_LANGS) {
      const notice = join(DATA, lang, "NOTICE.md");
      expect(existsSync(notice), `${lang}/NOTICE.md`).toBe(true);
      const text = readFileSync(notice, "utf8");
      expect(text).toMatch(/licen[cs]e/i);
      expect(text).toContain("games-word-lists.py");
      expect(readFileSync(join(DATA, lang, "index.ts"), "utf8")).toMatch(/^\/\/ Generated by webapp\/scripts\/games-word-lists\.py/);
      expect(WORD_SOURCES[lang].length, `${lang} credited`).toBeGreaterThan(0);
    }
    const game = readFileSync(join(SRC, "plugins", "games", "words", "WordsGame.tsx"), "utf8");
    expect(game).toContain("WORD_SOURCES[lang]");
  });
});

test.describe("word game: its own game", () => {
  test("no other game's name, word list or palette", () => {
    const files = [
      ...walk(join(SRC, "plugins", "games")),
      ...walk(join(SRC, "app", "games")),
      join(SRC, "app", "settings", "games", "page.tsx"),
    ].filter((f) => /\.(tsx?|css|json|md)$/.test(f));
    // The colours of the best-known five-letter guessing game, light and dark.
    const palette = ["#6aaa64", "#c9b458", "#787c7e", "#538d4e", "#b59f3b", "#3a3a3c", "#86888a"];
    for (const file of files) {
      const source = readFileSync(file, "utf8").toLowerCase();
      expect(source, `${file}: name`).not.toContain("wordle");
      expect(source, `${file}: borrowed list`).not.toContain("cfreshman");
      expect(source, `${file}: borrowed list`).not.toContain("nytimes");
      for (const colour of palette) expect(source, `${file}: ${colour}`).not.toContain(colour);
    }
    for (const locale of ["en", "de", "fr", "zh"]) {
      const bundle = readFileSync(join(WEBAPP, "messages", `${locale}.json`), "utf8").toLowerCase();
      expect(bundle, `${locale}.json`).not.toContain("wordle");
    }
    expect(existsSync(join(SRC, "app", "games", "wordle"))).toBe(false);
    expect(existsSync(join(SRC, "plugins", "games", "wordle"))).toBe(false);
  });

  test("every string the game shows is translated in every language", () => {
    const game = readFileSync(join(SRC, "plugins", "games", "words", "WordsGame.tsx"), "utf8");
    const keys = [...new Set([...game.matchAll(/\bt\("(\w+)"/g)].map((m) => m[1]))];
    expect(keys.length).toBeGreaterThan(15);
    for (const locale of ["en", "de", "fr", "zh"]) {
      const words = JSON.parse(readFileSync(join(WEBAPP, "messages", `${locale}.json`), "utf8")).games.words;
      for (const key of [...keys, "name", "tagline"]) {
        expect(typeof words[key], `${locale}: games.words.${key}`).toBe("string");
        expect(words[key].trim()).not.toBe("");
      }
    }
    // No hard-coded prose in the markup: text nodes are expressions or empty.
    const jsxText = [...game.matchAll(/>\s*([A-Za-z][A-Za-z ,.'!?-]{3,})\s*</g)].map((m) => m[1]);
    expect(jsxText).toEqual([]);
  });
});
