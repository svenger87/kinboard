"use client";

import { useEffect, useRef } from "react";
import { useLocale, useTranslations } from "next-intl";

type Translate = (key: string, values?: Record<string, string | number>) => string;
import { useScreensaverSettings } from "@/hooks/use-screensaver-settings";
import {
  loadTriviaBank,
  resolveTriviaBankLanguage,
  triviaBankSource,
  type TriviaBank,
} from "@/lib/trivia/banks";

/**
 * Trivia: pick a category and difficulty, answer 10 questions,
 * streaks earn bonus points. The question bank is the one for the
 * family's trivia language (Settings -> Screensaver; the registry
 * and the rule are lib/trivia/banks.ts, shared with the screensaver
 * card), baked into the app — sources and licences in
 * lib/trivia/NOTICE.md. No network.
 */
export function TriviaGame() {
  const rootRef = useRef<HTMLDivElement>(null);

  const t = useTranslations("games.trivia") as unknown as Translate;
  const locale = useLocale();
  const { settings, isLoading } = useScreensaverSettings();
  const language = resolveTriviaBankLanguage(settings.triviaLanguage, locale);
  const source = triviaBankSource(language);

  useEffect(() => {
    // Wait for the family's settings: they carry the trivia language,
    // and starting on the wrong bank only to swap it a moment later
    // would rebuild the setup panel under the player.
    if (!rootRef.current || isLoading) return;
    let cleanup: (() => void) | undefined;
    let cancelled = false;
    void loadTriviaBank(language).then((bank) => {
      if (cancelled || !rootRef.current) return;
      cleanup = initTrivia(rootRef.current, t, bank);
    });
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [t, language, isLoading]);

  return (
    <div ref={rootRef} className="kb-game kb-game-trivia">
      <div className="panel" id="setupPanel">
        <div className="setuprow">
          <label htmlFor="catSel">{t("category")}</label>
          <select id="catSel"></select>
        </div>
        <div className="setuprow">
          <label htmlFor="diffSel">{t("difficulty")}</label>
          <select id="diffSel" defaultValue="any">
            <option value="any">{t("anyDifficulty")}</option>
            <option value="0">{t("easy")}</option>
            <option value="1">{t("medium")}</option>
            <option value="2">{t("hard")}</option>
          </select>
        </div>
        <button id="startBtn">▶ {t("start")}</button>
        <div className="banknote" id="bankNote"></div>
      </div>

      <div className="panel" id="gamePanel" style={{ display: "none" }}>
        <div className="topbar">
          <span>{t("question")} <b id="qnum">1</b> / 10</span>
          <span>{t("score")} <b id="score">0</b></span>
          <span id="streak"></span>
        </div>
        <div className="progress"><div id="pbar" style={{ width: "0%" }}></div></div>
        <div className="chips"><span className="chip" id="chipCat"></span><span className="chip" id="chipDiff"></span></div>
        <div id="qtext"></div>
        <div className="answers" id="answers"></div>
        <div id="feedback"></div>
        <button id="nextBtn">{t("next")}</button>
      </div>

      <div className="panel" id="endPanel" style={{ display: "none" }}>
        <div className="big" id="endTitle">🎉</div>
        <div className="score" id="endScore"></div>
        <div className="sub" id="endSub"></div>
        <div className="row">
          <button id="againBtn">↻ {t("playAgain")}</button>
          <button id="changeBtn" className="ghost">{t("changeCategory")}</button>
        </div>
      </div>

      <div className="how">{t("how")}</div>
      <div className="how credit">{t("credit", { source: source.name, url: source.url, licence: source.licence })}</div>
    </div>
  );
}

function initTrivia(root: HTMLElement, t: Translate, QBANK: TriviaBank) {
  const el = <T extends HTMLElement = HTMLElement>(id: string) => root.querySelector<T>("#" + id)!;

  const DIFFNAMES = [t("easy"), t("medium"), t("hard")];
  const LETTERS = ["A", "B", "C", "D"];
  const catSel = el<HTMLSelectElement>("catSel");
  // A second mount (React runs effects twice in development) starts from an empty list.
  catSel.textContent = "";
  const diffSel = el<HTMLSelectElement>("diffSel");
  const setupPanel = el("setupPanel");
  const gamePanel = el("gamePanel");
  const endPanel = el("endPanel");

  /* Category picker, with question counts */
  {
    const counts = QBANK.cats.map(() => 0);
    QBANK.qs.forEach(q => counts[q[0]]++);
    const any = document.createElement("option");
    any.value = "any";
    any.textContent = t("anyCategory", { count: QBANK.qs.length });
    catSel.appendChild(any);
    QBANK.cats.forEach((name, i) => {
      const o = document.createElement("option");
      o.value = String(i);
      o.textContent = `${name.replace(/^Entertainment: |^Science: /, "")} (${counts[i]})`;
      catSel.appendChild(o);
    });
    el("bankNote").textContent =
      t("bankNote", { questions: QBANK.qs.length, categories: QBANK.cats.length });
  }

  function shuffled<T>(a: T[]): T[] {
    a = a.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  /* Seen-tracking: don't repeat questions until the pool runs dry. */
  function loadSeen(): Set<number> {
    try { return new Set(JSON.parse(localStorage.getItem("triviaseen") || "[]")); }
    catch { return new Set(); }
  }
  function saveSeen(seen: Set<number>) {
    let arr = [...seen];
    if (arr.length > 4000) arr = arr.slice(arr.length - 4000);
    localStorage.setItem("triviaseen", JSON.stringify(arr));
  }

  type GameState = {
    picks: number[]; at: number; score: number; correct: number;
    streak: number; bestStreak: number; locked: boolean;
  };
  let game: GameState | null = null;
  const timeouts: ReturnType<typeof setTimeout>[] = [];
  const later = (fn: () => void, ms: number) => { timeouts.push(setTimeout(fn, ms)); };

  function startGame() {
    const cat = catSel.value, diff = diffSel.value;
    const pool = QBANK.qs.map((q, i) => i).filter(i => {
      const q = QBANK.qs[i];
      return (cat === "any" || q[0] === +cat) && (diff === "any" || q[1] === +diff);
    });
    const seen = loadSeen();
    let fresh = pool.filter(i => !seen.has(i));
    if (fresh.length < 10) { pool.forEach(i => seen.delete(i)); fresh = pool; }
    const picks = shuffled(fresh).slice(0, 10);
    picks.forEach(i => seen.add(i));
    saveSeen(seen);
    game = { picks, at: 0, score: 0, correct: 0, streak: 0, bestStreak: 0, locked: false };
    setupPanel.style.display = "none";
    endPanel.style.display = "none";
    gamePanel.style.display = "block";
    showQuestion();
  }

  function showQuestion() {
    const g = game!;
    const q = QBANK.qs[g.picks[g.at]];
    g.locked = false;
    el("qnum").textContent = String(g.at + 1);
    el("score").textContent = String(g.score);
    el("streak").textContent = g.streak >= 2 ? t("streak", { count: g.streak }) : "";
    (el("pbar") as HTMLElement).style.width = (g.at / 10 * 100) + "%";
    el("chipCat").textContent = QBANK.cats[q[0]].replace(/^Entertainment: |^Science: /, "");
    el("chipDiff").textContent = DIFFNAMES[q[1]];
    el("qtext").textContent = q[2];
    el("feedback").textContent = "";
    const nextBtn = el<HTMLButtonElement>("nextBtn");
    nextBtn.style.display = "none";
    const answers = shuffled([
      { text: q[3], right: true },
      { text: q[4], right: false },
      { text: q[5], right: false },
      { text: q[6], right: false },
    ]);
    const box = el("answers");
    box.innerHTML = "";
    answers.forEach((a, i) => {
      const b = document.createElement("button");
      b.className = "ans";
      const letter = document.createElement("span");
      letter.className = "letter";
      letter.textContent = LETTERS[i];
      b.appendChild(letter);
      b.appendChild(document.createTextNode(a.text));
      b.addEventListener("click", () => answer(b, a.right, answers));
      box.appendChild(b);
    });
  }

  function answer(btn: HTMLButtonElement, right: boolean, answers: { text: string; right: boolean }[]) {
    const g = game!;
    if (g.locked) return;
    g.locked = true;
    const buttons = [...el("answers").children] as HTMLButtonElement[];
    buttons.forEach((b, i) => {
      b.disabled = true;
      if (answers[i].right) b.classList.add("right");
      else if (b === btn) b.classList.add("wrong");
      else b.classList.add("dim");
    });
    const fb = el("feedback");
    if (right) {
      g.streak++;
      g.bestStreak = Math.max(g.bestStreak, g.streak);
      const gain = 100 + 10 * (g.streak - 1);
      g.score += gain;
      g.correct++;
      fb.textContent = g.streak >= 2 ? t("correctStreak", { points: gain, count: g.streak }) : t("correct", { points: 100 });
      fb.style.color = "var(--g-ok)";
      blip(720);
    } else {
      g.streak = 0;
      fb.textContent = t("wrong");
      fb.style.color = "var(--g-no)";
      blip(210);
    }
    el("score").textContent = String(g.score);
    el("streak").textContent = g.streak >= 2 ? t("streak", { count: g.streak }) : "";
    (el("pbar") as HTMLElement).style.width = ((g.at + 1) / 10 * 100) + "%";
    const nextBtn = el<HTMLButtonElement>("nextBtn");
    nextBtn.textContent = g.at === 9 ? t("seeScore") : t("next");
    nextBtn.style.display = "block";
  }

  function next() {
    const g = game!;
    g.at++;
    if (g.at >= 10) return endGame();
    showQuestion();
  }

  function endGame() {
    const g = game!;
    gamePanel.style.display = "none";
    endPanel.style.display = "block";
    const best = +(localStorage.getItem("triviabest") || 0);
    if (g.score > best) localStorage.setItem("triviabest", String(g.score));
    const titles: [number, string][] = [
      [10, t("end10")],
      [8, t("end8")],
      [6, t("end6")],
      [4, t("end4")],
      [0, t("end0")],
    ];
    el("endTitle").textContent = titles.find(([min]) => g.correct >= min)![1];
    el("endScore").textContent =
      t("endScore", { correct: g.correct, points: g.score });
    el("endSub").textContent =
      t("endSub", { streak: g.bestStreak, best: Math.max(best, g.score) });
    [523, 659, 784].forEach((f, k) => later(() => blip(f), k * 120));
  }

  let actx: AudioContext | null = null;
  function blip(freq: number) {
    try {
      actx = actx || new (window.AudioContext || (window as any).webkitAudioContext)();
      const o = actx.createOscillator(), g = actx.createGain();
      o.frequency.value = freq; o.type = "sine";
      g.gain.setValueAtTime(0.07, actx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, actx.currentTime + 0.14);
      o.connect(g).connect(actx.destination);
      o.start(); o.stop(actx.currentTime + 0.15);
    } catch { /* sound is a bonus */ }
  }

  el("startBtn").addEventListener("click", startGame);
  el("nextBtn").addEventListener("click", next);
  el("againBtn").addEventListener("click", startGame);
  el("changeBtn").addEventListener("click", () => {
    endPanel.style.display = "none";
    setupPanel.style.display = "block";
  });

  return () => {
    timeouts.forEach(clearTimeout);
  };
}
