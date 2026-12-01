// rewards-catalogue.mjs — the demo family's rewards, in each capture language.
//
// A reward's title is text a parent typed, so the database holds it in one
// language only. The captures come in English and German, and a German shot
// with "Choose movie night" on it (or an English one with "Filmabend
// aussuchen") gives the game away. So the demo's rewards come from this list,
// in the language of the captures that follow:
//
//   4-anonymize.mjs     renames every real reward from this list (and the
//                       requests that copied its title), in CAPTURE_LANG
//   4b-seed-extras.mjs  puts the list in place in CAPTURE_LANG (an existing
//                       reward is re-titled, a missing one added) and checks it
//   14-moments.spec.ts  runs 4b with CAPTURE_LANG=<lang> before each language's
//                       rewards shot, and checks the cards on screen
//
// CAPTURE_LANG is "de" (the default) or "en". Entries are matched across
// languages by position: entry i's German and English titles are one reward.

export const CAPTURE_LANGS = ["de", "en"];

/** Sorted by cost, as the rewards page shows them. */
export const REWARDS = [
  { icon: "📖", cost: 15, de: "Extra Gutenachtgeschichte", en: "Extra bedtime story" },
  { icon: "🎬", cost: 30, de: "Filmabend aussuchen", en: "Choose movie night" },
  { icon: "🍦", cost: 40, de: "Eis essen gehen", en: "Go out for ice cream" },
  { icon: "🌙", cost: 50, de: "Länger aufbleiben", en: "Stay up later" },
  { icon: "🍕", cost: 60, de: "Abendessen aussuchen", en: "Pick what's for dinner" },
  { icon: "🎲", cost: 80, de: "Spieleabend mit allen", en: "Family games night" },
  { icon: "🏊", cost: 120, de: "Ausflug ins Schwimmbad", en: "Trip to the pool" },
  { icon: "🎡", cost: 400, de: "Tag im Freizeitpark", en: "Day at the theme park" },
];

/** The capture language from CAPTURE_LANG (default "de"); anything else throws. */
export function captureLang(env = process.env) {
  const lang = (env.CAPTURE_LANG || "de").trim();
  if (!CAPTURE_LANGS.includes(lang)) throw new Error(`CAPTURE_LANG=${lang}: expected one of ${CAPTURE_LANGS.join(", ")}`);
  return lang;
}

const norm = (s) => String(s ?? "").trim().toLowerCase();

/** The catalogue entry a title belongs to, in any language (or -1). */
export function rewardIndex(title) {
  const t = norm(title);
  return REWARDS.findIndex((r) => CAPTURE_LANGS.some((l) => norm(r[l]) === t));
}

/**
 * Titles that do not belong on a capture in `lang`: each one with why
 * ("in <other language>" or "not from the catalogue"). Empty when all is well.
 */
export function rewardLanguageProblems(titles, lang) {
  const out = [];
  for (const title of titles) {
    if (REWARDS.some((r) => norm(r[lang]) === norm(title))) continue;
    const other = CAPTURE_LANGS.find((l) => l !== lang && REWARDS.some((r) => norm(r[l]) === norm(title)));
    out.push({ title, problem: other ? `in ${other}` : "not from the catalogue" });
  }
  return out;
}
