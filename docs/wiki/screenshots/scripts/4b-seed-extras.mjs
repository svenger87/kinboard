#!/usr/bin/env node
// 4b-seed-extras.mjs — add synthetic notes + todos to the demo DB.
//
// Prod has zero rows in public.notes and public.todos, but the wiki
// pages for those features need content. This script adds a small,
// believable dataset.
//
// Rewards follow the capture language: CAPTURE_LANG=de|en (default de) puts
// the catalogue in rewards-catalogue.mjs in place in that language, re-titles
// requests that copied a reward's title, and then checks that no reward or
// request title is in the other language or off the catalogue (exit 1).
// VERIFY_ONLY=1 runs just that check.
//
// Idempotent: clears existing notes/todos before inserting.

import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { captureDay } from "./capture-date.mjs";
import { REWARDS, CAPTURE_LANGS, captureLang, rewardIndex, rewardLanguageProblems } from "./rewards-catalogue.mjs";

// "Today" for the seeded data: the day the captures pin the clock to.
const TODAY = captureDay();
// The language of the captures that follow (rewards are titled in it).
const LANG = captureLang();

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

const envPath = resolve(ROOT, "demo.env");
if (!existsSync(envPath)) {
  console.error("error: demo.env missing — run scripts/2-bringup.sh first.");
  process.exit(1);
}
const env = Object.fromEntries(
  readFileSync(envPath, "utf8").split("\n")
    .filter((l) => l && !l.startsWith("#") && l.includes("="))
    .map((l) => { const i = l.indexOf("="); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }),
);
const PROJECT_NAME = env.PROJECT_NAME || "kinboard-demo";
const DB_CONTAINER = `${PROJECT_NAME}-db`;

function pgQuery(sql) {
  const r = spawnSync("docker", ["exec", "-i", DB_CONTAINER, "psql", "-U", "postgres", "-d", "postgres", "-tA", "-c", sql], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`psql failed: ${r.stderr}`);
  return r.stdout.trim();
}
function pgExec(batch) {
  const r = spawnSync("docker", ["exec", "-i", DB_CONTAINER, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], { input: batch, encoding: "utf8" });
  if (r.status !== 0) { console.error("psql:", r.stderr); throw new Error("psql exec failed"); }
}
const q = (s) => s === null ? "NULL" : "'" + String(s).replace(/'/g, "''") + "'";

// Free text that may name a reward: a parent's point adjustment, a booking.
const NOTE_COLS = [["todo_point_awards", "note"], ["pocket_money_transactions", "note"]];
/**
 * Every reward and every reward request on the demo must be titled from the
 * catalogue, in LANG, and no note may name a catalogue reward in the other
 * language. Prints counts only (titles are not echoed); exits 1 on a problem.
 */
function checkRewardLanguage() {
  const titles = pgQuery(`SELECT title FROM public.point_rewards UNION ALL SELECT title FROM public.point_redemptions`)
    .split("\n").filter(Boolean);
  const problems = rewardLanguageProblems(titles, LANG);
  // …and no note naming a catalogue reward in the other language
  const notes = pgQuery(NOTE_COLS.map(([t, c]) => `SELECT ${c} FROM public.${t} WHERE ${c} IS NOT NULL`).join(" UNION ALL ")).toLowerCase();
  for (const r of REWARDS) for (const l of CAPTURE_LANGS.filter((l) => l !== LANG)) {
    if (new RegExp(`(?<![\\p{L}\\p{N}])${r[l].toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "u").test(notes)) problems.push({ title: r[l], problem: `in ${l} (a note)` });
  }
  const byKind = Object.entries(Object.groupBy(problems, (p) => p.problem)).map(([k, v]) => `${v.length} ${k}`).join(", ");
  console.log(`  ${problems.length === 0 ? "ok  " : "FAIL"} reward titles in ${LANG}: ${titles.length} checked${problems.length ? `, ${byKind}` : ""}`);
  if (problems.length) {
    console.error(`\nReward titles are not all ${LANG}. Do not capture: run CAPTURE_LANG=${LANG} node scripts/4b-seed-extras.mjs.`);
    process.exit(1);
  }
}
if (process.env.VERIFY_ONLY) {
  console.log(`Checking the rewards against CAPTURE_LANG=${LANG}…`);
  checkRewardLanguage();
  process.exit(0);
}

// -----------------------------------------------------------------------
// Read family + people IDs from anonymized DB
// -----------------------------------------------------------------------
const familyId = pgQuery("SELECT id FROM public.families LIMIT 1");
if (!familyId) {
  console.error("error: no families in demo DB. Did you run restore + anonymize?");
  process.exit(1);
}

const people = pgQuery("SELECT id, name FROM public.people").split("\n").filter(Boolean)
  .map((r) => { const [id, name] = r.split("|"); return { id, name }; });
if (people.length === 0) {
  console.error("error: no people. Did anonymize succeed?");
  process.exit(1);
}

// -----------------------------------------------------------------------
// Seed notes — table is (content TEXT, pinned BOOLEAN). Content is free-form
// markdown; for screenshots we put a heading on line 1 so it reads like a
// titled note.
// -----------------------------------------------------------------------
const notes = [
  { content: "**Wifi-Gast**\n\nSSID: GuestHouse\nPasswort: kitchen-2026", pinned: true },
  { content: "**Paket Dienstag**\n\nAmazon-Paket kommt Dienstag zwischen 10-12 Uhr. Bitte beim Nachbarn abgeben falls niemand zu Hause.", pinned: false },
  { content: "**Schlüssel beim Nachbarn**\n\nReserveschlüssel ist bei den Müllers (Hausnummer 47).", pinned: false },
  { content: "**Pflanzen gießen**\n\nDie Monstera braucht *jeden Mittwoch* Wasser. Nicht zu viel — Erde nur leicht feucht halten.", pinned: false },
];

// -----------------------------------------------------------------------
// Seed todos — mix of states/priorities/people
// (schema: completed BOOLEAN, recurrence TEXT, source_device_id UUID)
// -----------------------------------------------------------------------
const todos = [
  // Overdue
  { title: "Zahnarzttermin verschieben", priority: "high", days_offset: -3, person_idx: 0, completed: false },
  // Today
  { title: "Müll rausbringen", priority: "normal", days_offset: 0, person_idx: 1, completed: false },
  { title: "Spülmaschine ausräumen", priority: "low", days_offset: 0, person_idx: null, completed: false },
  // This week
  { title: "Geschenk für Oma kaufen", priority: "high", days_offset: 4, person_idx: 0, completed: false },
  { title: "Auto zum TÜV", priority: "urgent", days_offset: 5, person_idx: 0, completed: false },
  { title: "Steuererklärung anfangen", priority: "normal", days_offset: 6, person_idx: 0, completed: false },
  { title: "Druckerpapier nachkaufen", priority: "low", days_offset: 2, person_idx: null, completed: false },
  // Later
  { title: "Garten mähen", priority: "normal", days_offset: 12, person_idx: 1, completed: false },
  { title: "Familienurlaub buchen", priority: "high", days_offset: 21, person_idx: 0, completed: false },
  // No date
  { title: "Buch zurück in Bibliothek bringen", priority: "low", days_offset: null, person_idx: 2, completed: false },
  // Completed (recent)
  { title: "Geburtstagskarte schreiben", priority: "normal", days_offset: -1, person_idx: 0, completed: true },
  { title: "Teppich saugen", priority: "low", days_offset: -2, person_idx: 1, completed: true },
];

// -----------------------------------------------------------------------
// Build SQL
// -----------------------------------------------------------------------
// DELETE, not TRUNCATE … CASCADE: a cascade would also empty
// todo_point_awards (it references todos), and with it every child's points.
// A deleted todo's awards keep their points (todo_id → NULL).
const sql = ["BEGIN;", "DELETE FROM public.notes;", "DELETE FROM public.todos;"];

// Helper to detect schema columns at insert time
const noteCols = pgQuery("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='notes'").split("\n").filter(Boolean);
const todoCols = pgQuery("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='todos'").split("\n").filter(Boolean);

if (noteCols.length === 0) {
  console.warn("warning: public.notes table missing — skipping notes seed.");
} else {
  console.log("Seeding notes…");
  for (const n of notes) {
    const colList = ["family_id", "content"];
    const valList = [q(familyId), q(n.content)];
    if (noteCols.includes("pinned")) { colList.push("pinned"); valList.push(n.pinned ? "true" : "false"); }
    // dated a few days before the capture day, not on the day the seed ran
    const ago = notes.indexOf(n) * 2 + 1;
    for (const c of ["created_at", "updated_at"]) if (noteCols.includes(c)) { colList.push(c); valList.push(`(DATE '${TODAY}' - ${ago} + TIME '09:15')::timestamptz`); }
    sql.push(`INSERT INTO public.notes (${colList.join(", ")}) VALUES (${valList.join(", ")});`);
  }
}

if (todoCols.length === 0) {
  console.warn("warning: public.todos table missing — skipping todos seed.");
} else {
  console.log("Seeding todos…");
  for (const t of todos) {
    const dueExpr = t.days_offset === null ? "NULL" : `(DATE '${TODAY}' + INTERVAL '${t.days_offset} days')`;
    const personId = t.person_idx === null ? "NULL" : q(people[t.person_idx % people.length].id);
    const lastCompleted = t.completed ? `(DATE '${TODAY}' - 1 + TIME '18:00')::timestamptz` : "NULL";

    const colList = ["family_id", "title", "priority"];
    const valList = [q(familyId), q(t.title), q(t.priority)];

    if (todoCols.includes("due_date")) { colList.push("due_date"); valList.push(dueExpr); }
    if (todoCols.includes("person_id")) { colList.push("person_id"); valList.push(personId); }
    if (todoCols.includes("completed")) { colList.push("completed"); valList.push(t.completed ? "true" : "false"); }
    if (todoCols.includes("last_completed")) { colList.push("last_completed"); valList.push(lastCompleted); }

    sql.push(`INSERT INTO public.todos (${colList.join(", ")}) VALUES (${valList.join(", ")});`);
  }
}

// Shopping: the list is replaced outright with unbranded fresh goods, named
// in LANG, a few already ticked off. Nothing comes from the family's
// catalogue: its pictures are packshots of branded products found by web
// image search, with no licence anyone can vouch for. Every picture here is
// an Unsplash photo (Unsplash License, free to use, no attribution required);
// the comment after each entry is its page, so the licence stays traceable.
// The page lists newest first, so the first entry is added last: bakery leads,
// and the phone shot, which shows only the top of the list, has a ticked item.
const unsplash = (id) => `https://images.unsplash.com/${id}?w=160&h=160&fit=crop&q=70`;
const SHOPPING = [
  { en: "Sourdough loaf", de: "Sauerteigbrot", category: "backwaren", image: "photo-1549413468-cd78edb7e75c" }, // unsplash.com/photos/kU7TkW9FIJY (Maria Orlova)
  { en: "Baguette", de: "Baguette", category: "backwaren", image: "photo-1586765501019-cbe3973ef8fa", checked: true }, // unsplash.com/photos/USg-3Z9T4uY (Tommaso Urli)
  { en: "Bananas", de: "Bananen", category: "obst_gemuese", image: "photo-1571771894821-ce9b6c11b08e" }, // unsplash.com/photos/fczCr7MdE7U (Giorgio Trovato)
  { en: "Tomatoes", de: "Tomaten", category: "obst_gemuese", image: "photo-1582284540020-8acbe03f4924" }, // unsplash.com/photos/eb26eV-ys_k (engin akyurt)
  { en: "Apples", de: "Äpfel", category: "obst_gemuese", image: "photo-1560806887-1e4cd0b6cbd6" }, // unsplash.com/photos/wXuzS9xR49M (Matheus Cenali)
  { en: "Broccoli", de: "Brokkoli", category: "obst_gemuese", image: "photo-1459411621453-7b03977f4bfc" }, // unsplash.com/photos/m1t-RJ1iCIU (Annie Spratt)
  { en: "Carrots", de: "Karotten", category: "obst_gemuese", image: "photo-1598170845058-32b9d6a5da37", checked: true }, // unsplash.com/photos/GHRT9j21m2M (K8)
  { en: "Lemons", de: "Zitronen", category: "obst_gemuese", image: "photo-1598960809231-5504c3b90a6f", checked: true }, // unsplash.com/photos/hr3a-VnCIYY (Elena Baidak)
  { en: "Eggs", de: "Eier", category: "milchprodukte", image: "photo-1587486913049-53fc88980cfc" }, // unsplash.com/photos/oDJxJb4y5tE (Mockup Graphics)
  { en: "Salmon fillet", de: "Lachsfilet", category: "fleisch", image: "photo-1499125562588-29fb8a56b5d5" }, // unsplash.com/photos/kC9KUtSiflw (Caroline Attwood)
  { en: "Coffee beans", de: "Kaffeebohnen", category: "getraenke", image: "photo-1447933601403-0c6688de566e" }, // unsplash.com/photos/TD4DBagg2wE (Mike Kenneally)
  { en: "Rice", de: "Reis", category: "vorrat", image: "photo-1586201375761-83865001e31c", checked: true }, // unsplash.com/photos/-LdilhDx3sk (Pierre Bamin)
];
sql.push(`DELETE FROM public.shopping_items WHERE family_id = ${q(familyId)};`);
SHOPPING.forEach((s, i) => {
  sql.push(`INSERT INTO public.shopping_items (family_id, name, category, image_url, checked, created_at)
    VALUES (${q(familyId)}, ${q(s[LANG])}, ${q(s.category)}, ${q(unsplash(s.image))}, ${s.checked ? "true" : "false"},
      (DATE '${TODAY}' - 1 + TIME '09:00' - ${i} * INTERVAL '5 minutes')::timestamptz);`);
});

// Meals: move the plans, whole weeks at a time, so the latest planned week is
// the week the captures pin the clock to (scripts/capture-date.mjs).
sql.push(`DO $$
DECLARE
  target date := DATE '${TODAY}';
  latest date;
  shift int;
BEGIN
  SELECT max(date) INTO latest FROM public.meal_plan_entries WHERE deleted_at IS NULL;
  IF latest IS NULL THEN RETURN; END IF;
  -- whole weeks, landing the latest planned day in the target's week or just after
  shift := (floor((target - latest)::numeric / 7)::int + 1) * 7;
  IF shift = 0 THEN RETURN; END IF;
  UPDATE public.meal_plan_entries SET date = date + shift;
  -- in two steps: one (family, week_start) is unique, and a week can land on the next one's slot
  UPDATE public.meal_plans SET week_start = week_start + shift + 36400;
  UPDATE public.meal_plans SET week_start = week_start - 36400;
END $$;`);

// Nothing seasonal in the wiki: no festival dressing (snow caps on the
// cards, costumes on the creatures, the festival's colour wash) and no
// weather effects over Home or the screensaver. Both are the family's own
// switches (lib/festival-settings.ts, lib/weather-effects.ts).
for (const [key, patch] of [["festivals", { enabled: false }], ["weather_effects", { enabled: false }]]) {
  sql.push(`INSERT INTO public.settings (family_id, key, value) VALUES (${q(familyId)}, ${q(key)}, ${q(JSON.stringify(patch))}::jsonb)
    ON CONFLICT (family_id, key) DO UPDATE SET value = public.settings.value || EXCLUDED.value;`);
}

// No screensaver while capturing: a page that takes a while to settle would
// otherwise be shot as the screensaver (12-layouts sets its own for its shot).
sql.push(`UPDATE public.settings SET value = value || '{"screensaverTimeout": 0, "weatherEffects": false}'::jsonb WHERE key = 'screensaver';`);

// Rewards, in the capture language. Prod's family has few or none, and a
// title is whatever a parent typed in one language; the rewards page needs a
// believable list in the language of the shot. Each catalogue entry is
// matched by its title in any language: found, it is re-titled into LANG
// (cost and icon kept); missing, it is added. A request copied its reward's
// title when it was made (point_redemptions.title), so it follows the same
// mapping. Titles off the catalogue are left for the check below to catch.
console.log(`Rewards in ${LANG}…`);
const rewardRows = pgQuery("SELECT title FROM public.point_rewards WHERE family_id = " + q(familyId)).split("\n").filter(Boolean);
const have = new Set(rewardRows.map(rewardIndex).filter((i) => i >= 0));
REWARDS.forEach((r, i) => {
  const any = CAPTURE_LANGS.map((l) => r[l].toLowerCase());
  const match = `lower(btrim(title)) IN (${any.map(q).join(", ")})`;
  sql.push(`UPDATE public.point_rewards SET title = ${q(r[LANG])} WHERE ${match} AND title <> ${q(r[LANG])};`);
  sql.push(`UPDATE public.point_redemptions SET title = ${q(r[LANG])} WHERE ${match} AND title <> ${q(r[LANG])};`);
  // a parent's adjustment note or a booking note that names the reward
  for (const l of CAPTURE_LANGS.filter((l) => l !== LANG)) {
    const pat = `\\m${r[l].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\M`;
    for (const [t, c] of NOTE_COLS) sql.push(`UPDATE public.${t} SET ${c} = regexp_replace(${c}, ${q(pat)}, ${q(r[LANG])}, 'gi') WHERE ${c} ~* ${q(pat)};`);
  }
  if (!have.has(i)) {
    sql.push(`INSERT INTO public.point_rewards (family_id, title, cost_points, icon, active)
      VALUES (${q(familyId)}, ${q(r[LANG])}, ${r.cost}, ${q(r.icon)}, true);`);
  }
});

sql.push("COMMIT;");
pgExec(sql.join("\n"));

const noteCount = noteCols.length ? pgQuery("SELECT count(*) FROM public.notes") : "0";
const todoCount = todoCols.length ? pgQuery("SELECT count(*) FROM public.todos") : "0";
const rewardCount = pgQuery("SELECT count(*) FROM public.point_rewards");
console.log(`\nSeeded. notes=${noteCount}, todos=${todoCount}, rewards=${rewardCount} (${LANG}).`);
checkRewardLanguage();
