"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Delete } from "lucide-react";
import {
  EMPTY_STATS,
  RULES,
  WORD_SOURCES,
  cells,
  loadWordData,
  mergeKeyState,
  normaliseChar,
  normaliseWord,
  recordResult,
  scoreGuess,
  wordLangFor,
  type Score,
  type Stats,
  type WordData,
  type WordLang,
} from "./logic";

const REVEAL_STEP_MS = 140;
const SCORE_CLASS: Record<Score, string> = { 2: "hit", 1: "near", 0: "miss" };

function statsKey(lang: WordLang) {
  return `kb-games-words-stats-${lang}`;
}

function readStats(lang: WordLang): Stats {
  try {
    const raw = localStorage.getItem(statsKey(lang));
    return raw ? { ...EMPTY_STATS, ...JSON.parse(raw) } : EMPTY_STATS;
  } catch {
    return EMPTY_STATS;
  }
}

function writeStats(lang: WordLang, s: Stats) {
  try {
    localStorage.setItem(statsKey(lang), JSON.stringify(s));
  } catch {
    /* a private window keeps no stats; the game plays on */
  }
}

interface Guess {
  cells: string[];
  scores: Score[];
}

/**
 * The word game: guess the hidden word, every guess scored cell by cell.
 * It plays in the app's language — a five-letter word in English, German
 * and French, a four-character idiom in Chinese — from word lists that
 * ship with the app (./data, with their sources in each NOTICE.md).
 */
export function WordsGame() {
  const t = useTranslations("games.words");
  const lang = wordLangFor(useLocale());
  const rules = RULES[lang];

  const [data, setData] = useState<WordData | null>(null);
  const [answer, setAnswer] = useState<string[]>([]);
  const [guesses, setGuesses] = useState<Guess[]>([]);
  const [current, setCurrent] = useState<string[]>([]);
  const [keyState, setKeyState] = useState<Record<string, Score>>({});
  const [message, setMessage] = useState("");
  const [shakeRow, setShakeRow] = useState(0);
  const [revealing, setRevealing] = useState(false);
  const [result, setResult] = useState<"won" | "lost" | null>(null);
  const [stats, setStats] = useState<Stats>(EMPTY_STATS);
  const [typed, setTyped] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const newGame = useCallback((d: WordData) => {
    setAnswer(cells(d.answers[Math.floor(Math.random() * d.answers.length)]));
    setGuesses([]);
    setCurrent([]);
    setKeyState({});
    setMessage("");
    setResult(null);
    setRevealing(false);
    setTyped("");
  }, []);

  useEffect(() => {
    let live = true;
    setData(null);
    setStats(readStats(lang));
    loadWordData(lang).then((d) => {
      if (!live) return;
      setData(d);
      newGame(d);
    });
    return () => {
      live = false;
    };
  }, [lang, newGame]);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const reject = useCallback((text: string) => {
    setMessage(text);
    setShakeRow((n) => n + 1);
  }, []);

  const submit = useCallback(
    (guessCells: string[]) => {
      if (!data || result || revealing) return;
      if (guessCells.length < rules.length) return reject(t("notEnough", { length: rules.length }));
      if (!data.allowed.has(guessCells.join(""))) return reject(t("notInList"));
      const scores = scoreGuess(guessCells, answer);
      const next = [...guesses, { cells: guessCells, scores }];
      setGuesses(next);
      setCurrent([]);
      setTyped("");
      setMessage("");
      setRevealing(true);
      timer.current = setTimeout(() => {
        setRevealing(false);
        setKeyState((prev) => mergeKeyState(prev, guessCells, scores));
        const won = scores.every((s) => s === 2);
        if (won || next.length === rules.tries) {
          setResult(won ? "won" : "lost");
          setStats((prev) => {
            const updated = recordResult(prev, won);
            writeStats(lang, updated);
            return updated;
          });
        }
      }, rules.length * REVEAL_STEP_MS + 260);
    },
    [answer, data, guesses, lang, reject, result, revealing, rules.length, rules.tries, t],
  );

  const press = useCallback(
    (key: string) => {
      if (!data || result || revealing) return;
      if (key === "Enter") return submit(current);
      if (key === "Backspace") {
        setCurrent((c) => c.slice(0, -1));
        return;
      }
      const ch = normaliseChar(key, lang);
      if (ch && current.length < rules.length) setCurrent([...current, ch]);
    },
    [current, data, lang, result, revealing, rules.length, submit],
  );

  // A physical keyboard plays the letter games; the idiom game types into its field.
  useEffect(() => {
    if (!rules.keyboard) return;
    function onKeydown(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (e.key === "Enter" || e.key === "Backspace" || [...e.key].length === 1) {
        // Enter on a focused key would also click it and type its letter again.
        if (e.key === "Enter") e.preventDefault();
        press(e.key);
      }
    }
    document.addEventListener("keydown", onKeydown);
    return () => document.removeEventListener("keydown", onKeydown);
  }, [press, rules.keyboard]);

  function submitTyped(e: FormEvent) {
    e.preventDefault();
    submit(cells(normaliseWord(typed, lang)).slice(0, rules.length + 1));
  }

  const word = answer.join("");
  const shown = (data?.display[word] ?? word).toUpperCase();
  const pinyin = data?.pinyin[word];
  const scoreName = useMemo(
    () => ({ 2: t("legendHit"), 1: t("legendNear"), 0: t("legendMiss") }) as Record<Score, string>,
    [t],
  );

  const rows = Array.from({ length: rules.tries }, (_, r) => {
    if (r < guesses.length) return { cells: guesses[r].cells, scores: guesses[r].scores, state: "done" as const };
    if (r === guesses.length && !result) {
      const live = rules.keyboard ? current : cells(normaliseWord(typed, lang)).slice(0, rules.length);
      return { cells: live, scores: null, state: "live" as const };
    }
    return { cells: [], scores: null, state: "empty" as const };
  });

  return (
    <div className={`kb-game kb-game-words lang-${lang}`} data-lang={lang}>
      <div className="bar">
        <button type="button" className="action" onClick={() => data && newGame(data)} disabled={!data}>
          {t("newWord")}
        </button>
      </div>
      <div className="stats">
        <span>{t("played")} <b>{stats.played}</b></span>
        <span>{t("won")} <b>{stats.wins}</b></span>
        <span>{t("streak")} <b>{stats.streak}</b></span>
        <span>{t("bestStreak")} <b>{stats.best}</b></span>
      </div>

      <div className="msg" role="status" aria-live="polite">{data ? message : t("loading")}</div>

      <div className="grid" style={{ ["--words-len" as string]: rules.length }}>
        {rows.map((row, r) => (
          <div
            key={r === guesses.length ? `live-${r}-${shakeRow}` : r}
            className={`row${r === guesses.length && shakeRow > 0 && message ? " shake" : ""}`}
          >
            {Array.from({ length: rules.length }, (_, c) => {
              const ch = row.cells[c] ?? "";
              const score = row.scores?.[c];
              const cls = score === undefined ? "" : ` ${SCORE_CLASS[score]} reveal`;
              return (
                <div
                  key={c}
                  className={`tile${ch ? " filled" : ""}${cls}`}
                  style={score === undefined ? undefined : { animationDelay: `${c * REVEAL_STEP_MS}ms` }}
                  aria-label={score === undefined ? undefined : `${ch.toUpperCase()}: ${scoreName[score]}`}
                >
                  {ch}
                </div>
              );
            })}
          </div>
        ))}
      </div>

      {result && (
        <div className="banner" role="status">
          {result === "won"
            ? t("wonMessage", { count: guesses.length, word: shown })
            : t("lostMessage", { word: shown })}
          {pinyin && <span className="pinyin">{pinyin}</span>}
        </div>
      )}

      {rules.keyboard ? (
        <div className="keys" role="group" aria-label={t("keyboard")}>
          {rules.keyboard.map((letters, ri) => (
            <div className="krow" key={ri}>
              {ri === rules.keyboard!.length - 1 && (
                <button type="button" className="key wide" onClick={() => press("Enter")}>
                  {t("enter")}
                </button>
              )}
              {Array.from(letters).map((ch) => (
                <button
                  type="button"
                  key={ch}
                  className={`key${keyState[ch] === undefined ? "" : ` ${SCORE_CLASS[keyState[ch]]}`}`}
                  onClick={() => press(ch)}
                >
                  {ch}
                </button>
              ))}
              {ri === rules.keyboard!.length - 1 && (
                <button type="button" className="key wide" onClick={() => press("Backspace")} aria-label={t("backspace")}>
                  <Delete className="size-5" aria-hidden="true" />
                </button>
              )}
            </div>
          ))}
        </div>
      ) : (
        <form className="typed" onSubmit={submitTyped}>
          <input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            aria-label={t("inputLabel")}
            placeholder={t("inputPlaceholder")}
            lang={lang}
            autoComplete="off"
            disabled={!data || !!result}
          />
          <button type="submit" className="action" disabled={!data || !!result}>
            {t("guess")}
          </button>
          {Object.keys(keyState).length > 0 && (
            <div className="seen" aria-label={t("seenLabel")}>
              {Object.entries(keyState).map(([ch, s]) => (
                <span key={ch} className={`seen-char ${SCORE_CLASS[s]}`}>{ch}</span>
              ))}
            </div>
          )}
        </form>
      )}

      <div className="how">
        <p>{rules.keyboard ? t("howLetters", { length: rules.length, tries: rules.tries }) : t("howIdiom", { tries: rules.tries })}</p>
        <ul className="legend">
          <li><span className="swatch hit" aria-hidden="true" />{t("legendHit")}</li>
          <li><span className="swatch near" aria-hidden="true" />{t("legendNear")}</li>
          <li><span className="swatch miss" aria-hidden="true" />{t("legendMiss")}</li>
        </ul>
        <p className="credit">
          {t("credit")}{" "}
          {WORD_SOURCES[lang].map((s, i) => (
            <span key={s.name}>
              {i > 0 && ", "}
              <a href={s.url} target="_blank" rel="noopener noreferrer">{s.name}</a> ({s.licence})
            </span>
          ))}
        </p>
      </div>
    </div>
  );
}
