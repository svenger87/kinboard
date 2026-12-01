#!/usr/bin/env node
// 4-anonymize.mjs — scrub PII from the restored demo DB, then prove it.
//
// Pre-req: 3-restore.sh (prod dump restored into the demo postgres).
//
// 1. Collects every real name the database knows (people, birthdays, the
//    family, Google mapping rules, devices) and maps each name token to a
//    stable fake (German Faker, never one of the real tokens).
// 2. Rewrites or removes what a person wrote or what identifies the family:
//    names, avatars (base64 photos), event titles/descriptions/locations,
//    messages, device names and fingerprints, the join code, dates of birth,
//    integration URLs (HA → the local mock), camera addresses, the weather
//    location, savings goal names and pictures, reward titles (from the
//    catalogue in rewards-catalogue.mjs, in CAPTURE_LANG), every integration secret
//    and session, notification and
//    assistant history, derived attention items and domain events.
//    Home Assistant entity ids, rooms, device, player, car and camera names
//    are mapped onto the generic household in ha-generic.mjs.
// 3. Replaces every remaining occurrence of a real name token in EVERY text
//    and JSON column of the public schema (a safety net for free text).
// 4. Verifies: dumps the anonymized public schema and searches it for every
//    real name token, the family name, the old join code, the home town,
//    private hostnames/IPs and the integration domains; regenerates
//    mocks/ha/entities.json and searches the settings, the HA tables and that
//    file for every real HA entity id, name and device model. Exits 1 on any hit.
//
// The real values are held in memory only; nothing is written to disk.
// Idempotent: a re-run treats the current (fake) names as the ones to replace.
//
// Usage:  cd docs/wiki/screenshots && npm install && node scripts/4-anonymize.mjs

import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { Faker, de, base } from "@faker-js/faker";
import { REWARDS, captureLang, rewardLanguageProblems } from "./rewards-catalogue.mjs";
import { buildEntityMap, buildRoomMap, mapStrings, entityIdsIn, friendlyName, CAMERAS, VEHICLE_NAME, CATALOGUE } from "./ha-generic.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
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
const DB_CONTAINER = `${env.PROJECT_NAME || "kinboard-demo"}-db`;
const MOCK_HOST = env.MOCK_HOST || "localhost";

function psql(sql, { user = "supabase_admin", tuples = true } = {}) {
  const args = ["exec", "-i", DB_CONTAINER, "psql", "-U", user, "-d", "postgres", "-X", "-q", "-v", "ON_ERROR_STOP=1"];
  if (tuples) args.push("-tA");
  const r = spawnSync("docker", args, { input: sql, encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`psql failed: ${r.stderr}`);
  return r.stdout.trim();
}
const rows = (sql) => psql(sql).split("\n").filter(Boolean).map((l) => l.split("|"));
const q = (s) => (s === null || s === undefined ? "NULL" : "'" + String(s).replace(/'/g, "''") + "'");
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---------------------------------------------------------------------------
// 1. What is real
// ---------------------------------------------------------------------------
console.log("Reading real identifiers from the demo DB (kept in memory only)…");
const people = rows("SELECT id, name FROM public.people ORDER BY created_at");
const birthdays = rows("SELECT id, name FROM public.birthdays ORDER BY created_at");
const families = rows("SELECT id, name, join_code FROM public.families");
const devices = rows("SELECT id, name FROM public.devices ORDER BY created_at");
const mappingPatterns = rows(
  `SELECT r->>'pattern' FROM public.settings s, jsonb_array_elements(s.value->'mapping_rules') r
   WHERE s.key = 'google_calendar' AND jsonb_typeof(s.value->'mapping_rules') = 'array'`,
).map((r) => r[0]);
const weatherCity = psql(`SELECT value->>'city' FROM public.settings WHERE key = 'weather_location'`);
const integrationHosts = rows(
  `SELECT value->>'url' FROM public.settings WHERE key IN ('home_assistant','immich') AND value->>'url' <> ''`,
).map((r) => { try { return new URL(r[0]).hostname; } catch { return null; } }).filter(Boolean);

// Words that appear in names but identify no one ("Oma Erna" → only "Erna").
const STOP = new Set(["oma", "opa", "tante", "onkel", "von", "van", "der", "die", "das", "de", "und", "mama", "papa", "baby", "familie", "family", "geburtstag"]);
const realTokens = new Set();
const addTokens = (name) => {
  for (const t of String(name ?? "").split(/[\s,./()&+-]+/)) {
    if (t.length >= 3 && !STOP.has(t.toLowerCase()) && /\p{L}/u.test(t)) realTokens.add(t);
  }
};
const DEMO_FAMILY = "Familie Sommer";
[...people.map((p) => p[1]), ...birthdays.map((b) => b[1]), ...families.map((f) => f[1]).filter((n) => n !== DEMO_FAMILY), ...mappingPatterns].forEach(addTokens);
const realLower = new Set([...realTokens].map((t) => t.toLowerCase()));
console.log(`  people=${people.length} birthdays=${birthdays.length} families=${families.length} devices=${devices.length} name tokens=${realTokens.size}`);

// ---------------------------------------------------------------------------
// Stable fakes: the same real token always maps to the same fake one.
// ---------------------------------------------------------------------------
const faker = new Faker({ locale: [de, base] });
// A fake must not be, or look like, a real token (edit distance ≤ 2).
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
const looksReal = (fake) => [...realLower].some((r) => distance(r, fake.toLowerCase()) <= 2);
const seedOf = (s) => parseInt(crypto.createHash("sha256").update(s).digest("hex").slice(0, 8), 16);
const tokenMap = new Map();
const usedFakes = new Set();
function fakeToken(real, kind) {
  const key = `${kind}:${real.toLowerCase()}`;
  if (tokenMap.has(key)) return tokenMap.get(key);
  let fake;
  for (let i = 0; i < 50; i++) {
    faker.seed(seedOf(`${key}#${i}`));
    fake = kind === "last" ? faker.person.lastName() : faker.person.firstName();
    if (!looksReal(fake) && !usedFakes.has(fake.toLowerCase()) && !/\s/.test(fake)) break;
  }
  usedFakes.add(fake.toLowerCase());
  tokenMap.set(key, fake);
  return fake;
}
// First tokens are first names; any later token a surname.
function fakeName(real) {
  const parts = String(real).trim().split(/\s+/);
  return parts.map((p, i) => (STOP.has(p.toLowerCase()) || p.length < 3 ? p : fakeToken(p, i === 0 ? "first" : "last"))).join(" ");
}
// The family itself gets ordinary German names (they are on every screen):
// grown-ups and children from their own lists, in the order they were added.
{
  const kids = rows("SELECT id, is_child FROM public.people ORDER BY created_at");
  const pick = { true: ["Mia", "Paul", "Emil", "Lotta", "Ida", "Ben", "Frieda", "Theo"], false: ["Lena", "Jonas", "Anna", "Tobias", "Katrin", "Stefan", "Julia", "Markus", "Sabine", "Thomas"] };
  people.forEach(([id, name], i) => {
    const first = String(name).trim().split(/\s+/)[0];
    const key = `first:${first.toLowerCase()}`;
    if (tokenMap.has(key) || first.length < 3) return;
    const list = pick[kids[i]?.[1] === "t"];
    const fake = list.find((n) => !looksReal(n) && !usedFakes.has(n.toLowerCase()));
    if (fake) { tokenMap.set(key, fake); usedFakes.add(fake.toLowerCase()); }
  });
}
// For the generic scrub: one replacement per real token, first-name flavoured.
const scrubPairs = [...realTokens].map((t) => [t, tokenMap.get(`first:${t.toLowerCase()}`) ?? tokenMap.get(`last:${t.toLowerCase()}`) ?? fakeToken(t, "first")]);

// ---------------------------------------------------------------------------
// 2. Targeted rewrites
// ---------------------------------------------------------------------------
const sql = ["BEGIN;", "SET session_replication_role = replica;"];

// families: a fake name and an obviously placeholder join code (the settings
// page shows the code in large type; no image should show one that looks real)
const newJoinCode = "DEMO01";
for (const [fid] of families) sql.push(`UPDATE public.families SET name = ${q(DEMO_FAMILY)}, join_code = ${q(newJoinCode)} WHERE id = ${q(fid)};`);

// ---------------------------------------------------------------------------
// Dates. Nothing here is derived from a real date: every birthday and birth
// date is drawn fresh (crypto.randomInt, no seeding), and only the share of
// children / adults / "year unknown" is kept, as a proportion.
// ---------------------------------------------------------------------------
const THIS_YEAR = new Date().getFullYear();
const pad2 = (n) => String(n).padStart(2, "0");
const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
/** A uniform day of `year`, as YYYY-MM-DD. */
function randomDayOf(year) {
  const d = new Date(Date.UTC(year, 0, 1 + crypto.randomInt(isLeap(year) ? 366 : 365)));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}
const randomYear = (from, to) => from + crypto.randomInt(to - from + 1);
/** A fresh date from `draw()`, never the original one. */
function freshDate(original, draw) {
  for (;;) { const d = draw(); if (d !== original) return d; }
}

// The originals, for the self-check only (kept in memory).
const origBirthdays = new Map(rows("SELECT id, date::text FROM public.birthdays").map(([id, d]) => [id, d]));
const origBirthDates = new Map(rows("SELECT id, birth_date::text, is_child FROM public.people WHERE birth_date IS NOT NULL").map(([id, d, c]) => [id, { d, child: c === "t" }]));

// people: fake names, no avatar (they were base64 photos), a random birth
// date in a year that fits a child or a grown-up
for (const [id, name] of people) {
  const orig = origBirthDates.get(id);
  const birth = orig ? freshDate(orig.d, () => randomDayOf(orig.child ? randomYear(THIS_YEAR - 13, THIS_YEAR - 3) : randomYear(1972, 1994))) : null;
  sql.push(`UPDATE public.people SET name = ${q(fakeName(name))}, avatar_url = NULL,
    birth_date = ${birth ? q(birth) + "::date" : "NULL"} WHERE id = ${q(id)};`);
}
// birthdays: fake names, no images, a random date. Which group each one gets
// (child / adult / year unknown, stored as this year) is drawn at random with
// the real data's proportions, not taken from the row.
{
  const years = [...origBirthdays.values()].map((d) => Number(d.slice(0, 4)));
  const n = Math.max(1, years.length);
  const pUnknown = years.filter((y) => y === THIS_YEAR).length / n;
  const pChild = years.filter((y) => y !== THIS_YEAR && y >= THIS_YEAR - 18).length / n;
  const drawBirthday = () => {
    const r = crypto.randomInt(1_000_000) / 1_000_000;
    if (r < pUnknown) return randomDayOf(THIS_YEAR);
    if (r < pUnknown + pChild) return randomDayOf(randomYear(2010, Math.min(2025, THIS_YEAR - 1)));
    return randomDayOf(randomYear(1955, 2000));
  };
  for (const [id, name] of birthdays) {
    const date = freshDate(origBirthdays.get(id), drawBirthday);
    sql.push(`UPDATE public.birthdays SET name = ${q(fakeName(name))}, image_url = NULL, date = ${q(date)}::date WHERE id = ${q(id)};`);
  }
}

// devices: neutral room/device names; nothing that recognises a browser
const DEVICE_NAMES = ["Flur", "Wohnzimmer", "Tablet", "Laptop", "Handy", "Arbeitszimmer", "Kinderzimmer", "Büro", "Auto", "Gästezimmer"];
let dn = 0;
for (const [id, name] of devices) {
  const keep = ["Küche", "Mein Gerät"].includes(name);
  sql.push(`UPDATE public.devices SET name = ${q(keep ? name : DEVICE_NAMES[dn++ % DEVICE_NAMES.length])},
    fingerprint = NULL, hardware_id = NULL, fingerprint_history = '{}',
    user_agent = 'Mozilla/5.0 (Demo)' WHERE id = ${q(id)};`);
}
const LAYOUT_NAMES = ["Küche hochkant", "Flur quer", "Laptop", "Büro"];
rows("SELECT id, name FROM public.layouts ORDER BY created_at").forEach(([id, name], i) => {
  sql.push(`UPDATE public.layouts SET name = ${q(name === "Küche" ? "Küche" : LAYOUT_NAMES[1 + (i % 3)])} WHERE id = ${q(id)};`);
});

// events: German template titles, except public waste collection and the
// holiday calendar; no description, location or remote ids. Private events
// are moved by a few whole weeks AND to a random weekday within that week at
// a random start time (07:00-20:00, on the quarter hour), keeping their
// duration, so neither the dates nor the family's weekly routine survive.
// All-day events (stored at 12:00 UTC) keep that and only move day.
// Public waste dates are shifted by whole weeks only, holidays not at all.
const EVENT_TITLES = [
  "Zahnarzt", "Kinderarzt", "Schwimmkurs", "Fußballtraining", "Klavierstunde", "Kindergeburtstag",
  "Elternabend", "Yoga", "Buchclub", "Familienessen", "Kinoabend", "Wocheneinkauf", "Tierarzt",
  "Werkstatt", "Gartenarbeit", "Projektmeeting", "Mittagessen mit Freunden", "Kaffee mit Nachbarn",
  "Wanderung", "Radtour", "Tennis", "Turnen", "Bibliothek", "Museumsbesuch", "Friseur", "Physio",
  "Laternenumzug", "Flohmarkt", "Schwimmbad", "Spieleabend",
];
const PUBLIC_TITLE = "(abfall|wertstoff|papierbeh|papiertonne|gelbe[rs]? (sack|tonne)|biotonne|feiertag)";
const shiftWeeks = [-3, -2, -1, 1, 2, 3][crypto.randomInt(6)];
const NOT_HOLIDAY_CAL = `NOT EXISTS (SELECT 1 FROM public.calendars c WHERE c.id = e.calendar_id AND c.google_calendar_id LIKE '%#holiday@%')`;
const TZ = "Europe/Berlin";
/** A new (weekday 0-6 from Monday, minute of day) that is not the original pair. */
function newSlot(origDow, origMin, allDay) {
  for (;;) {
    const dow = crypto.randomInt(7);
    const min = allDay ? origMin : 7 * 60 + 15 * crypto.randomInt((20 - 7) * 4 + 1);
    if (allDay ? dow !== origDow : !(dow === origDow && min === origMin)) return { dow, min };
  }
}
// The private events, with their Berlin weekday (0 = Monday) and minute of day.
const EV_SELECT = (where) => `SELECT e.id, e.all_day, (extract(isodow FROM e.start_at AT TIME ZONE '${TZ}')::int - 1),
    (extract(hour FROM e.start_at AT TIME ZONE '${TZ}') * 60 + extract(minute FROM e.start_at AT TIME ZONE '${TZ}'))::int,
    e.series_id
  FROM public.events e WHERE ${NOT_HOLIDAY_CAL} AND e.title !~* ${q(PUBLIC_TITLE)} ${where}`;
const origEvents = new Map(rows(EV_SELECT("")).map(([id, ad, dow, min, sid]) => [id, { allDay: ad === "t", dow: +dow, min: +min, sid: sid || null }]));

sql.push(`UPDATE public.events e SET
  title = CASE WHEN e.title ~* ${q(PUBLIC_TITLE)} THEN e.title
               ELSE (ARRAY[${EVENT_TITLES.map(q).join(",")}])[1 + (abs(hashtext(e.id::text)) % ${EVENT_TITLES.length})] END,
  description = NULL, location = NULL, google_event_id = NULL, caldav_href = NULL, caldav_etag = NULL,
  start_at = start_at + INTERVAL '${shiftWeeks} weeks', end_at = end_at + INTERVAL '${shiftWeeks} weeks'
  WHERE ${NOT_HOLIDAY_CAL};`);

// Recurring series move as one: a series gets one new weekday and time, and
// its rule's BYDAY, its first occurrence, its occurrences and their
// series_day / skipped_days all move by the same number of days.
const BYDAY = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
const seriesSlot = new Map();
for (const [sid, ad, dow, min] of rows(`SELECT s.id, s.all_day, (extract(isodow FROM s.first_start_at AT TIME ZONE '${TZ}')::int - 1),
    (extract(hour FROM s.first_start_at AT TIME ZONE '${TZ}') * 60 + extract(minute FROM s.first_start_at AT TIME ZONE '${TZ}'))::int
  FROM public.event_series s`)) {
  const slot = newSlot(+dow, +min, ad === "t");
  const days = slot.dow - +dow;
  seriesSlot.set(sid, { days, min: slot.min, allDay: ad === "t" });
  const timeExpr = (col) => ad === "t" ? `${col} + INTERVAL '${days} days'`
    : `((date_trunc('day', ${col} AT TIME ZONE '${TZ}') + INTERVAL '${days} days' + INTERVAL '${slot.min} minutes') AT TIME ZONE '${TZ}')`;
  sql.push(`UPDATE public.event_series SET
      first_end_at = ${timeExpr("first_start_at")} + (first_end_at - first_start_at),
      first_start_at = ${timeExpr("first_start_at")},
      rule = regexp_replace(rule, 'BYDAY=[A-Z,]+', 'BYDAY=' || ${q(BYDAY[slot.dow])}),
      skipped_days = (SELECT array_agg(d + ${days}) FROM unnest(skipped_days) d)
    WHERE id = ${q(sid)};`);
}
for (const [id, ev] of origEvents) {
  let days, min;
  if (ev.sid && seriesSlot.has(ev.sid)) ({ days, min } = seriesSlot.get(ev.sid));
  else { const slot = newSlot(ev.dow, ev.min, ev.allDay); days = slot.dow - ev.dow; min = slot.min; }
  const start = ev.allDay ? `start_at + INTERVAL '${days} days'`
    : `((date_trunc('day', start_at AT TIME ZONE '${TZ}') + INTERVAL '${days} days' + INTERVAL '${min} minutes') AT TIME ZONE '${TZ}')`;
  sql.push(`UPDATE public.events SET end_at = ${start} + (end_at - start_at), start_at = ${start}${ev.sid ? `, series_day = series_day + ${days}` : ""} WHERE id = ${q(id)};`);
}
sql.push(`UPDATE public.event_series SET title = (ARRAY[${EVENT_TITLES.map(q).join(",")}])[1 + (abs(hashtext(id::text)) % ${EVENT_TITLES.length})], description = NULL, location = NULL;`);

// School timetable: the subjects stay (they are generic), but which subject
// sits in which period is shuffled per child and day, and the real school's
// bell times give way to a generic schedule -- moved by 5 minutes at a time
// until no period starts when the real one did.
const origSchedules = new Map(rows("SELECT id, time_slots::text FROM public.schedules").map(([id, t]) => [id, JSON.parse(t)]));
const origPeriods = JSON.parse(psql("SELECT COALESCE((SELECT value::text FROM public.settings WHERE key = 'schedule_periods' LIMIT 1), '[]')"));
const GENERIC_BELLS = [["07:55", 45], ["08:45", 45], ["09:50", 45], ["10:40", 45], ["11:45", 45], ["12:35", 45], ["13:40", 45], ["14:30", 45], ["15:20", 45], ["16:10", 45]];
const toMin = (t) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
const toTime = (m) => `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
const realStarts = new Map();
for (const slots of origSchedules.values()) for (const sl of slots) if (sl.start) realStarts.set(String(sl.period), new Set([...(realStarts.get(String(sl.period)) ?? []), sl.start]));
for (const p of origPeriods) if (p.start) realStarts.set(String(p.num), new Set([...(realStarts.get(String(p.num)) ?? []), p.start]));
let bellShift = 0;
const bell = (period) => { const [t, len] = GENERIC_BELLS[Math.min(GENERIC_BELLS.length - 1, Math.max(0, period - 1))]; const s0 = toMin(t) + bellShift; return { start: toTime(s0), end: toTime(s0 + len) }; };
while ([...realStarts].some(([period, starts]) => starts.has(bell(Number(period)).start))) bellShift += 5;
const shuffled = (list) => {
  if (list.length < 2) return list.slice();
  for (;;) {
    const a = list.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
    if (a.some((v, i) => v !== list[i])) return a;
  }
};
for (const [id, slots] of origSchedules) {
  const subjects = shuffled(slots.map((sl) => sl.subject));
  const next = slots.map((sl, i) => ({ ...sl, subject: subjects[i], ...bell(Number(sl.period)) }));
  sql.push(`UPDATE public.schedules SET time_slots = ${q(JSON.stringify(next))}::jsonb WHERE id = ${q(id)};`);
}
if (origPeriods.length) {
  sql.push(`UPDATE public.settings SET value = ${q(JSON.stringify(origPeriods.map((p) => ({ ...p, ...bell(Number(p.num)) }))))}::jsonb WHERE key = 'schedule_periods';`);
}

// calendars: generic names, demo ids, no remote URLs
sql.push(`UPDATE public.calendars SET
  google_calendar_id = CASE WHEN google_calendar_id LIKE '%#holiday@%' THEN google_calendar_id
                            WHEN google_calendar_id IS NULL THEN NULL
                            ELSE 'demo-' || left(md5(id::text), 12) || '@group.calendar.google.com' END,
  caldav_url = NULL, caldav_server_url = NULL, caldav_ctag = NULL, caldav_last_error = NULL, ics_url = NULL, ics_etag = NULL;`);

// messages: believable family notes instead of what was written
const MESSAGES = [
  "Bin um 18 Uhr zurück 🙂", "Bitte Milch und Brot mitbringen", "Oma ruft heute Abend an",
  "Schwimmsachen nicht vergessen!", "Pizza heute Abend?", "Paket liegt beim Nachbarn",
  "Wer holt morgen die Kinder ab?", "Spülmaschine läuft schon",
];
rows("SELECT id FROM public.messages ORDER BY created_at").forEach(([id], i) => {
  sql.push(`UPDATE public.messages SET body = ${q(MESSAGES[i % MESSAGES.length])}, sender_label = NULL WHERE id = ${q(id)};`);
});

// recipes: drop the imported author handle ("… von someone") and the blurb
sql.push(`UPDATE public.recipes SET title = regexp_replace(title, '\\s+von\\s+\\S+$', ''), description = NULL;`);
// savings goals: what a child saves for is the child's own wish (a named toy,
// a brand) -- every goal gets a neutral name from this list and no picture,
// and the goal's old name is replaced wherever a booking note or a
// withdrawal reason repeats it
const GOAL_NAMES = ["Fahrrad", "Lego-Set", "Inliner", "Kinokarten", "Hörspielbox", "Fußball", "Malkasten", "Zelt fürs Zeltlager", "Skateboard", "Taschenlampe"];
const origGoals = rows("SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename='pocket_money_goals'").length ? rows("SELECT id, name FROM public.pocket_money_goals ORDER BY created_at, id") : [];
const goalNames = GOAL_NAMES.filter((n) => !origGoals.some(([, o]) => o.trim().toLowerCase() === n.toLowerCase()));
origGoals.forEach(([id, name], i) => {
  const fake = goalNames[i % goalNames.length];
  sql.push(`UPDATE public.pocket_money_goals SET name = ${q(fake)}, image_url = NULL, image_source = 'url' WHERE id = ${q(id)};`);
  if (name.trim().length >= 3) {
    const pat = `\\m${reEscape(name.trim())}\\M`;
    sql.push(`UPDATE public.pocket_money_transactions SET note = regexp_replace(note, ${q(pat)}, ${q(fake)}, 'gi') WHERE note ~* ${q(pat)};`);
    sql.push(`UPDATE public.pocket_money_withdrawal_requests SET reason = regexp_replace(reason, ${q(pat)}, ${q(fake)}, 'gi') WHERE reason ~* ${q(pat)};`);
  }
});
// point rewards: a reward is what this family promises its children ("an
// hour of <game>", a named outing) -- every reward is renamed from the demo
// catalogue (rewards-catalogue.mjs), in the capture language CAPTURE_LANG
// (default de; 4b-seed-extras.mjs switches it per language), with the
// catalogue's icon. A request copied its reward's title when it was made, so
// it takes the new title of its reward (or, with the reward gone, of the
// reward that had its title); a parent's adjustment note or a booking note
// that repeats an old title gets the new one.
const REWARD_LANG = captureLang();
const hasTable = (t) => rows(`SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename=${q(t)}`).length > 0;
const origRewards = hasTable("point_rewards") ? rows("SELECT id, title FROM public.point_rewards ORDER BY cost_points, created_at, id") : [];
const rewardTitleMap = new Map(); // old title (lower) -> new title
origRewards.forEach(([id, title], i) => {
  const r = REWARDS[i % REWARDS.length];
  rewardTitleMap.set(title.trim().toLowerCase(), r[REWARD_LANG]);
  sql.push(`UPDATE public.point_rewards SET title = ${q(r[REWARD_LANG])}, icon = ${q(r.icon)} WHERE id = ${q(id)};`);
  sql.push(`UPDATE public.point_redemptions SET title = ${q(r[REWARD_LANG])}, icon = ${q(r.icon)} WHERE reward_id = ${q(id)};`);
});
if (hasTable("point_redemptions")) {
  const orphans = rows("SELECT id, title FROM public.point_redemptions WHERE reward_id IS NULL ORDER BY created_at, id");
  orphans.forEach(([id, title], i) => {
    const r = REWARDS[(origRewards.length + i) % REWARDS.length];
    const fake = rewardTitleMap.get(title.trim().toLowerCase()) ?? r[REWARD_LANG];
    rewardTitleMap.set(title.trim().toLowerCase(), fake);
    sql.push(`UPDATE public.point_redemptions SET title = ${q(fake)}, icon = ${q(REWARDS.find((x) => x[REWARD_LANG] === fake).icon)} WHERE id = ${q(id)};`);
  });
}
for (const [old, fake] of rewardTitleMap) {
  if (old.length < 3) continue;
  const pat = `\\m${reEscape(old)}\\M`;
  if (hasTable("todo_point_awards")) sql.push(`UPDATE public.todo_point_awards SET note = regexp_replace(note, ${q(pat)}, ${q(fake)}, 'gi') WHERE note ~* ${q(pat)};`);
  sql.push(`UPDATE public.pocket_money_transactions SET note = regexp_replace(note, ${q(pat)}, ${q(fake)}, 'gi') WHERE note ~* ${q(pat)};`);
}
// item notes
sql.push(`UPDATE public.shopping_items SET notes = NULL;`);
sql.push(`UPDATE public.recipe_ingredients SET notes = NULL;`);
sql.push(`DELETE FROM public.item_catalog WHERE name ~* '^(kondome?)$';`);
sql.push(`DELETE FROM public.shopping_items WHERE name ~* '^(kondome?)$';`);

// images that were copied locally (/storage/…) are not in the demo: point the
// rows back at the public source the copy was made from
for (const [table, col] of [["recipes", "image_url"], ["shopping_items", "image_url"], ["item_catalog", "image_url"], ["item_catalog", "thumbnail_url"], ["catalogue_items", "image_url"], ["pocket_money_goals", "image_url"], ["vehicles", "image_url"]]) {
  sql.push(`UPDATE public.${table} t SET ${col} = k.source_url FROM public.kept_images k WHERE t.${col} = k.local_url;`);
  sql.push(`UPDATE public.${table} SET ${col} = NULL WHERE ${col} LIKE '/storage/%';`);
}

// settings: surgical where the shape matters to the UI, rebuilt where it is all PII
sql.push(`UPDATE public.settings SET value = jsonb_set(value, '{url}', ${q(JSON.stringify(`http://${MOCK_HOST}:8123`))}) WHERE key = 'home_assistant';`);
sql.push(`UPDATE public.settings SET value = jsonb_build_object('url', '', 'selected_album', NULL) WHERE key = 'immich';`);
sql.push(`UPDATE public.settings SET value = jsonb_build_object('type', 'coordinates', 'lat', 52.52, 'lon', 13.405, 'city', 'Berlin') WHERE key = 'weather_location';`);
sql.push(`UPDATE public.settings SET value = value - 'palette' WHERE key = 'theme';`); // the default palette
sql.push(`UPDATE public.settings SET value = (value - 'credentials' - 'email' - 'password' - 'cookie' - 'session') || '{"credentials": null}' WHERE key = 'bring_settings';`);
sql.push(`UPDATE public.settings SET value = jsonb_set(value, '{cameras}', COALESCE((
    SELECT jsonb_agg(c || jsonb_build_object('stream_url', 'rtsp://camera-' || (c->>'position') || '.local:554/stream', 'auth', jsonb_build_object('type', 'none')))
    FROM jsonb_array_elements(value->'cameras') c), '[]')) WHERE key = 'cameras' AND jsonb_typeof(value->'cameras') = 'array';`);
sql.push(`UPDATE public.settings SET value = (value - 'enabled_calendars' - 'connected_email' - 'email' - 'account_email')
    || jsonb_build_object('enabled_calendars', COALESCE((SELECT jsonb_agg(google_calendar_id) FROM public.calendars WHERE google_calendar_id LIKE 'demo-%'), '[]'))
    WHERE key = 'google_calendar';`);

// ---------------------------------------------------------------------------
// Home Assistant. Entity ids, room names and device names describe the house
// (the rooms, what the lamps stand on, the vacuum's, the battery's and the
// car's model). Every one is mapped onto the generic household in
// ha-generic.mjs, consistently, so each reference still resolves; mock HA
// serves the same set (generate-mock-entities.mjs, run below).
// ---------------------------------------------------------------------------
const tableExists = (t) => rows(`SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename=${q(t)}`).length > 0;
const jsonRows = (t, cols) => (tableExists(t)
  ? JSON.parse(psql(`SELECT COALESCE(json_agg(x), '[]')::text FROM (SELECT ${cols} FROM public.${t} ORDER BY position, created_at) x`))
  : []);
const haSettings = JSON.parse(psql(`SELECT COALESCE((SELECT value::text FROM public.settings WHERE key = 'home_assistant' LIMIT 1), '{}')`));
const camerasSetting = JSON.parse(psql(`SELECT COALESCE((SELECT value::text FROM public.settings WHERE key = 'cameras' LIMIT 1), '{}')`));
const haRooms = jsonRows("rooms", "id, name");
const haCatalogue = jsonRows("catalogue_items", "id, entity_id, name, room");
const haMedia = jsonRows("media_players", "id, nickname, config");
const haVehicles = jsonRows("vehicles", "id, nickname, config");

const entityMap = buildEntityMap({
  ha: haSettings, vehicles: haVehicles, media: haMedia,
  others: haCatalogue.map((c) => c.entity_id).filter(Boolean),
});
// What the self-check looks for afterwards (in memory only): the real ids,
// every name a person gave a room, device, card, player, car or camera, and
// the device models in the ids ("<brand>_<model>_battery" → "<brand> <model>").
const haRealIds = [...entityMap.keys()];
const roomList = [...haRooms.map((r) => r.name), ...(haSettings.rooms_config?.rooms ?? []).map((r) => r.name), ...haCatalogue.map((c) => c.room)].filter(Boolean);
const haCards = [...(haSettings.dashboards ?? []).flatMap((d) => d.cards ?? []), ...(haSettings.dashboard_cards ?? [])];
const haRealNames = new Set([
  ...roomList,
  ...haCards.map((c) => c.display_name),
  ...(haSettings.rooms_config?.rooms ?? []).flatMap((r) => (r.entities ?? []).map((e) => e.display_name)),
  ...[haSettings.energy_config?.power_chart_entities, haSettings.energy_config?.energy_chart_entities].flatMap((l) => (l ?? []).map((e) => e.label)),
  ...haCatalogue.map((c) => c.name), ...haMedia.map((m) => m.nickname), ...haVehicles.map((v) => v.nickname),
  ...(camerasSetting.cameras ?? []).map((c) => c.name),
].filter((n) => typeof n === "string" && n.trim().length >= 3));
// Device models: a slug prefix several real ids share ("x_y_z_status",
// "x_y_z_battery" → "x_y_z"), when it has at least two segments.
const haModels = new Set();
{
  const objs = haRealIds.map((id) => id.split(".")[1].split("_"));
  for (const a of objs) for (const b of objs) {
    if (a === b) continue;
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    if (n >= 2 && n < Math.max(a.length, b.length)) haModels.add(a.slice(0, n).join("_"));
  }
  // the shortest shared prefix is the device ("x_y_z", not "x_y_z_total"),
  // and words the generic household uses itself ("tyre_pressure_front") are
  // no model
  for (const m of [...haModels]) if ([...haModels].some((o) => o !== m && m.startsWith(`${o}_`))) haModels.delete(m);
  const genericText = [...CATALOGUE.values()].map((e) => `${e.id} ${e.name}`).join(" ").toLowerCase();
  for (const m of [...haModels]) if (genericText.includes(m) || genericText.includes(m.replace(/_/g, " "))) haModels.delete(m);
}
const roomMap = buildRoomMap([...new Set(roomList)], [...haRealNames]);
const genericFor = (realId) => entityMap.get(realId) ?? realId;
const nameFor = (realId) => friendlyName(genericFor(realId));
{
  const ha = mapStrings(haSettings, entityMap);
  for (const d of ha.dashboards ?? []) {
    if (roomMap.has(d.name)) d.name = roomMap.get(d.name).name;
    for (const c of d.cards ?? []) if (c.display_name) c.display_name = friendlyName(c.entity_id);
  }
  for (const c of ha.dashboard_cards ?? []) if (c.display_name) c.display_name = friendlyName(c.entity_id);
  for (const r of ha.rooms_config?.rooms ?? []) {
    const m = roomMap.get(r.name);
    if (m) Object.assign(r, { name: m.name, icon: m.icon });
    for (const e of r.entities ?? []) if (e.display_name) e.display_name = friendlyName(e.entity_id);
  }
  for (const l of [ha.energy_config?.power_chart_entities, ha.energy_config?.energy_chart_entities]) {
    for (const e of l ?? []) if (e.label) e.label = friendlyName(e.entity_id);
  }
  for (const [i, e] of (ha.embedded_dashboards ?? []).entries()) e.title = `Dashboard ${i + 1}`;
  // merged over the row, so the mock url set above stays
  delete ha.url; delete ha.access_token;
  if (Object.keys(haSettings).length) sql.push(`UPDATE public.settings SET value = (value - 'access_token') || ${q(JSON.stringify(ha))}::jsonb WHERE key = 'home_assistant';`);
}
for (const r of haRooms) {
  const m = roomMap.get(r.name);
  if (m) sql.push(`UPDATE public.rooms SET name = ${q(m.name)}, icon = ${q(m.icon)} WHERE id = ${q(r.id)};`);
}
for (const c of haCatalogue) {
  const room = c.room && roomMap.has(c.room) ? roomMap.get(c.room).name : c.room;
  const name = c.entity_id ? nameFor(c.entity_id) : c.name;
  // no picture: the one a parent picked is a photo of their own model
  sql.push(`UPDATE public.catalogue_items SET entity_id = ${q(c.entity_id ? genericFor(c.entity_id) : null)}, name = ${q(name)}, room = ${q(room)}${c.entity_id ? ", image_url = NULL" : ""} WHERE id = ${q(c.id)};`);
}
for (const m of haMedia) {
  const cfg = mapStrings(m.config ?? {}, entityMap);
  const id = entityIdsIn(cfg)[0];
  sql.push(`UPDATE public.media_players SET config = ${q(JSON.stringify(cfg))}::jsonb, nickname = ${q(id ? friendlyName(id) : "Lautsprecher")} WHERE id = ${q(m.id)};`);
}
haVehicles.forEach((v, i) => {
  sql.push(`UPDATE public.vehicles SET config = ${q(JSON.stringify(mapStrings(v.config ?? {}, entityMap)))}::jsonb,
    nickname = ${q(i ? `${VEHICLE_NAME} ${i + 1}` : VEHICLE_NAME)} WHERE id = ${q(v.id)};`);
});
// camera names by position (their addresses were replaced above)
sql.push(`UPDATE public.settings SET value = jsonb_set(value, '{cameras}', COALESCE((
    SELECT jsonb_agg(c || jsonb_build_object('name', COALESCE((${q(JSON.stringify(CAMERAS))}::jsonb)->>(n::int - 1), 'Kamera ' || n)) ORDER BY n)
    FROM jsonb_array_elements(value->'cameras') WITH ORDINALITY AS t(c, n)), '[]')) WHERE key = 'cameras' AND jsonb_typeof(value->'cameras') = 'array';`);
console.log(`  Home Assistant: ${entityMap.size} entity ids, ${roomMap.size} rooms, ${haMedia.length} media players, ${haVehicles.length} vehicles mapped to the generic household`);

// secrets, sessions, tokens and history: none of it belongs in a demo
for (const t of [
  "integration_secrets", "integration_tokens", "integration_idempotency", "integration_clients",
  "oauth_authorization_requests", "device_sessions", "push_subscriptions", "notification_logs",
  "scheduled_notifications", "assistant_action_requests", "attention_items", "domain_events", "kept_images",
]) {
  if (rows(`SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename=${q(t)}`).length) sql.push(`DELETE FROM public.${t};`);
}
// …except the one the HA mock needs (it accepts any token)
sql.push(`INSERT INTO public.integration_secrets (family_id, key, value) SELECT id, 'home_assistant', '{"access_token": "demo-token-not-real"}' FROM public.families;`);

// ---------------------------------------------------------------------------
// 3. Generic scrub: every real name token, in every text/JSON column
// ---------------------------------------------------------------------------
const textCols = rows(
  `SELECT table_name, column_name, data_type FROM information_schema.columns
   WHERE table_schema = 'public' AND data_type IN ('text','character varying','jsonb','json')
     AND table_name IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public')`,
);
for (const [real, fake] of scrubPairs) {
  const pat = `\\m${reEscape(real)}\\M`;
  for (const [t, c, type] of textCols) {
    const isJson = type === "jsonb" || type === "json";
    const expr = isJson
      ? `regexp_replace(${c}::text, ${q(pat)}, ${q(fake)}, 'gi')::${type}`
      : `regexp_replace(${c}, ${q(pat)}, ${q(fake)}, 'gi')`;
    sql.push(`UPDATE public.${t} SET ${c} = ${expr} WHERE ${c}${isJson ? "::text" : ""} ~* ${q(pat)};`);
  }
}
// …and every real Home Assistant entity id, wherever else it was copied to
for (const [real, generic] of [...entityMap].sort((a, b) => b[0].length - a[0].length)) {
  const pat = `\\m${reEscape(real)}\\M`;
  for (const [t, c, type] of textCols) {
    const isJson = type === "jsonb" || type === "json";
    const expr = isJson
      ? `regexp_replace(${c}::text, ${q(pat)}, ${q(generic)}, 'g')::${type}`
      : `regexp_replace(${c}, ${q(pat)}, ${q(generic)}, 'g')`;
    sql.push(`UPDATE public.${t} SET ${c} = ${expr} WHERE ${c}${isJson ? "::text" : ""} ~ ${q(pat)};`);
  }
}
sql.push("COMMIT;");

// VERIFY_ONLY=1 skips the rewrite: run it on a fresh restore to see the check fail
// (the date checks fail under it on any database, since nothing moved).
if (!process.env.VERIFY_ONLY) {
  console.log(`\nApplying anonymization (${sql.length} statements)…`);
  psql(sql.join("\n"), { tuples: false });
}

// ---------------------------------------------------------------------------
// 4. Verify against a dump of the anonymized data
// ---------------------------------------------------------------------------
console.log("Verifying: searching a dump of the anonymized public schema…");
const r = spawnSync("docker", ["exec", DB_CONTAINER, "pg_dump", "-U", "supabase_admin", "-d", "postgres",
  "--schema=public", "--data-only", "--column-inserts"], { encoding: "utf8", maxBuffer: 1 << 28 });
if (r.status !== 0) throw new Error(`pg_dump failed: ${r.stderr}`);
const dump = r.stdout;
const checks = [
  ["name tokens", [...realTokens].map((t) => new RegExp(`(?<![\\p{L}\\p{N}])${reEscape(t)}(?![\\p{L}\\p{N}])`, "iu"))],
  ["family name", families.filter(([, n]) => n !== DEMO_FAMILY).map(([, n]) => new RegExp(reEscape(n), "i"))],
  ["old join code", families.filter(([, , c]) => c !== newJoinCode).map(([, , c]) => new RegExp(`\\b${reEscape(c)}\\b`))],
  ["home town", weatherCity && weatherCity !== "Berlin" ? [new RegExp(reEscape(weatherCity.split(/[\s(]/)[0]), "i")] : []],
  ["integration hosts", integrationHosts.filter((h) => !["localhost", MOCK_HOST].includes(h)).flatMap((h) => [new RegExp(reEscape(h), "i"), new RegExp(reEscape(h.split(".").slice(-2).join(".")), "i")])],
  ["private IPs", [/\b(192\.168|10\.\d+|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+\b/]],
  ["base64 images", [/data:image\//]],
  ["e-mail addresses", [/[\w.+-]+@(?!group\.calendar\.google\.com|group\.v\.calendar\.google\.com|kinboard\.local)[\w-]+\.[\w.]+/]],
];
let failed = false;
for (const [label, regexes] of checks) {
  const hits = regexes.filter((re) => re.test(dump)).length;
  console.log(`  ${hits === 0 ? "ok  " : "FAIL"} ${label}: ${regexes.length} pattern(s), ${hits} found`);
  if (hits) failed = true;
}
// Home Assistant: no real entity id, no name a room, device, card, player,
// car or camera had, and no device model from the ids may be left in any
// setting, the HA tables (rooms, catalogue_items, media_players, vehicles) or
// mock HA's entities.json -- which is regenerated from the anonymized data
// first. (Under VERIFY_ONLY the file is checked as it is on disk.)
{
  if (!process.env.VERIFY_ONLY) {
    const g = spawnSync(process.execPath, [resolve(ROOT, "scripts/generate-mock-entities.mjs")], { encoding: "utf8" });
    if (g.status !== 0) { console.error(g.stderr); throw new Error("generate-mock-entities.mjs failed"); }
  }
  const strings = (node, out = []) => {
    if (typeof node === "string") out.push(node);
    else if (Array.isArray(node)) node.forEach((v) => strings(v, out));
    else if (node && typeof node === "object") Object.values(node).forEach((v) => strings(v, out)); // values, not keys
    return out;
  };
  const agg = (t, cols) => (tableExists(t) ? JSON.parse(psql(`SELECT COALESCE(json_agg(json_build_array(${cols})), '[]')::text FROM public.${t}`)) : []);
  const sources = [
    ["settings", strings(JSON.parse(psql("SELECT COALESCE(json_agg(value), '[]')::text FROM public.settings")))],
    ["HA tables", strings([agg("rooms", "name"), agg("catalogue_items", "entity_id, name, room, image_url"), agg("media_players", "nickname, config"), agg("vehicles", "nickname, color, config, image_url")])],
    ["entities.json", strings(JSON.parse(readFileSync(resolve(ROOT, "mocks/ha/entities.json"), "utf8")))],
  ];
  const word = (s) => new RegExp(`(?<![\\p{L}\\p{N}])${reEscape(s)}(?![\\p{L}\\p{N}])`, "iu");
  const models = [...haModels].flatMap((m) => {
    const parts = m.split("_");
    return [m, parts.join(" "), ...(parts.length >= 3 && parts[0].length >= 4 ? [parts[0]] : [])];
  });
  const haChecks = [
    ["HA entity ids", haRealIds.map((id) => new RegExp(`(?<![a-z0-9_.])${reEscape(id)}(?![a-z0-9_])`, "i"))],
    ["HA room/device/car/camera names", [...haRealNames].map(word)],
    ["HA device models", [...new Set(models)].map(word)],
  ];
  const pictures = tableExists("catalogue_items") ? Number(psql("SELECT count(*) FROM public.catalogue_items WHERE entity_id IS NOT NULL AND image_url IS NOT NULL")) : 0;
  console.log(`  ${pictures === 0 ? "ok  " : "FAIL"} HA device pictures in catalogue_items: ${pictures} found`);
  if (pictures) failed = true;
  for (const [label, regexes] of haChecks) {
    for (const [where, list] of sources) {
      const hits = regexes.filter((re) => list.some((s) => re.test(s))).length;
      console.log(`  ${hits === 0 ? "ok  " : "FAIL"} ${label} in ${where}: ${regexes.length} pattern(s), ${hits} found`);
      if (hits) failed = true;
    }
  }
}
// Savings goals: no goal's original name anywhere in the dump, no word of it
// (4+ letters) left in the pocket-money tables, every goal named from
// GOAL_NAMES, and no goal picture.
{
  const goalOrig = origGoals.map(([, n]) => n.trim()).filter((n) => n.length >= 3 && !GOAL_NAMES.some((g) => g.toLowerCase() === n.toLowerCase()));
  const word = (s) => new RegExp(`(?<![\\p{L}\\p{N}])${reEscape(s)}(?![\\p{L}\\p{N}])`, "iu");
  const goalWords = [...new Set(goalOrig.flatMap((n) => n.split(/[\s,./()&+-]+/)).filter((t) => t.length >= 4 && /\p{L}/u.test(t)
    && !GOAL_NAMES.some((g) => word(t).test(g))))];
  const pmText = psql(`SELECT COALESCE(string_agg(t, E'\\n'), '') FROM (
      SELECT name AS t FROM public.pocket_money_goals UNION ALL SELECT note FROM public.pocket_money_transactions
      UNION ALL SELECT reason FROM public.pocket_money_withdrawal_requests) x WHERE t IS NOT NULL`);
  const now = rows("SELECT name, (image_url IS NOT NULL)::text FROM public.pocket_money_goals");
  const goalChecks = [
    ["savings goal names in the dump", goalOrig.length, goalOrig.map(word).filter((re) => re.test(dump)).length],
    ["savings goal words in the pocket-money tables", goalWords.length, goalWords.map(word).filter((re) => re.test(pmText)).length],
    ["savings goals not from the neutral list", now.length, now.filter(([n]) => !GOAL_NAMES.includes(n)).length],
    ["savings goal pictures", now.length, now.filter(([, img]) => img === "true").length],
  ];
  for (const [label, total, hits] of goalChecks) {
    console.log(`  ${hits === 0 ? "ok  " : "FAIL"} ${label}: ${total} checked, ${hits} found`);
    if (hits) failed = true;
  }
}
// Rewards: no reward's or request's original title anywhere in the dump, and
// every reward and request titled from the catalogue in the capture language
// -- a German run with English reward names fails here, as does any title
// off the catalogue.
{
  const word = (t) => new RegExp(`(?<![\\p{L}\\p{N}])${reEscape(t)}(?![\\p{L}\\p{N}])`, "iu");
  const rewardOrig = [...rewardTitleMap.keys()].filter((t) => t.length >= 3 && !REWARDS.some((r) => Object.values(r).some((v) => String(v).toLowerCase() === t)));
  const titles = hasTable("point_rewards") ? psql("SELECT title FROM public.point_rewards UNION ALL SELECT title FROM public.point_redemptions").split("\n").filter(Boolean) : [];
  const problems = rewardLanguageProblems(titles, REWARD_LANG);
  const rewardChecks = [
    ["reward titles in the dump", rewardOrig.length, rewardOrig.map(word).filter((re) => re.test(dump)).length],
    [`reward titles not from the catalogue in ${REWARD_LANG}`, titles.length, problems.length],
  ];
  for (const [label, total, hits] of rewardChecks) {
    console.log(`  ${hits === 0 ? "ok  " : "FAIL"} ${label}: ${total} checked, ${hits} found`);
    if (hits) failed = true;
  }
}
// Dates and times: compared with the values read before the rewrite. (Under
// VERIFY_ONLY nothing was rewritten, so these fail by design -- that is the
// proof that they can.)
{
  const after = (sql) => new Map(rows(sql).map(([id, ...v]) => [id, v]));
  const bAfter = after("SELECT id, date::text FROM public.birthdays");
  const pAfter = after("SELECT id, birth_date::text FROM public.people");
  const eAfter = new Map(rows(EV_SELECT("")).map(([id, , dow, min]) => [id, { dow: +dow, min: +min }]));
  const sAfter = after("SELECT id, time_slots::text FROM public.schedules");
  const pdAfter = JSON.parse(psql("SELECT COALESCE((SELECT value::text FROM public.settings WHERE key = 'schedule_periods' LIMIT 1), '[]')"));
  const dateChecks = [
    ["birthday dates unchanged", [...origBirthdays].filter(([id, d]) => bAfter.get(id)?.[0] === d).length, origBirthdays.size],
    ["birth dates unchanged", [...origBirthDates].filter(([id, o]) => pAfter.get(id)?.[0] === o.d).length, origBirthDates.size],
    ["private events on their old weekday and start time", [...origEvents].filter(([id, o]) => { const a = eAfter.get(id); return a && a.dow === o.dow && a.min === o.min; }).length, origEvents.size],
    ["timetable slots at their old start time", [...origSchedules].reduce((n, [id, slots]) => {
      const now = JSON.parse(sAfter.get(id)?.[0] ?? "[]");
      return n + slots.filter((sl, i) => sl.start && now[i]?.start === sl.start).length;
    }, 0) + origPeriods.filter((p, i) => p.start && pdAfter[i]?.start === p.start).length,
      [...origSchedules.values()].reduce((n, s) => n + s.length, 0) + origPeriods.length],
  ];
  for (const [label, kept, total] of dateChecks) {
    console.log(`  ${kept === 0 ? "ok  " : "FAIL"} ${label}: ${kept} of ${total}`);
    if (kept) failed = true;
  }
}
if (failed) {
  console.error("\nAnonymization is NOT clean. Do not capture. (Matches are not printed on purpose.)");
  process.exit(1);
}
// Mark the database as anonymized: 5-bringup-app.sh refuses to start without
// it, and 3-restore.sh drops it with every restore of real data.
if (!process.env.VERIFY_ONLY) {
  psql(`CREATE TABLE IF NOT EXISTS tiedenwerk.screenshot_demo (anonymized_at timestamptz NOT NULL);
        TRUNCATE tiedenwerk.screenshot_demo; INSERT INTO tiedenwerk.screenshot_demo VALUES (now());`, { tuples: false });
}
console.log(`\nClean. Family "${DEMO_FAMILY}", join code ${newJoinCode}.`);
console.log("Next: node scripts/4b-seed-extras.mjs, then scripts/5-bringup-app.sh");
