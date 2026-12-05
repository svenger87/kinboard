import { test, expect } from "@playwright/test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/**
 * The board shows the family's time on every device (#700). Browser code
 * turns an event's instant into a Date only through lib/family-wall-time.ts
 * (toFamilyWall, or eventLocalRange / toCalendarEvent with the family's
 * zone), and a screen that shows the family's days takes "now" from the
 * family's clock (useFamilyTime, familyNow), not the device's.
 *
 * "Browser code" is every file reachable by import from a client file
 * ("use client") or an app page or layout outside app/api. Four checks:
 *
 *  1. No line makes a Date of an event's start_at / end_at except through
 *     the helpers, or with a listed reason.
 *  2. No caller passes `undefined` as the zone to eventLocalRange,
 *     eventLocalFirstDay or toCalendarEvent -- "this device's own zone" --
 *     except with a listed reason.
 *  3. No browser code takes the device's zone as a zone to write or show,
 *     except lib/family-wall-time.ts, which names it for a family without one.
 *  4. In each screen that shows the family's days (SCREENS), no "now" or
 *     "today" comes from the device's clock (`new Date()`, `Date.now()`,
 *     isToday, toLocalDateKey() …) except with a listed reason; and every
 *     file that reads events for display is one of SCREENS or listed as
 *     pending, so a new one is checked from the start.
 */

const SRC = join(__dirname, "..", "src");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walk(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

const rel = (path: string) => relative(SRC, path).replaceAll("\\", "/");

function resolveImport(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = join(SRC, spec.slice(2));
  else if (spec.startsWith(".")) base = resolve(dirname(from), spec);
  else return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Every file the browser can load. */
function browserFiles(): Set<string> {
  const all = walk(SRC);
  const roots = all.filter((path) => {
    const file = rel(path);
    if (file.startsWith("app/api/")) return false;
    if (/^app\/(.*\/)?(page|layout)\.tsx$/.test(file)) return true;
    return /^\s*["']use client["']/.test(readFileSync(path, "utf8"));
  });
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length) {
    const path = queue.pop()!;
    if (seen.has(path)) continue;
    seen.add(path);
    const text = readFileSync(path, "utf8");
    // Type-only imports never reach the browser.
    for (const m of text.matchAll(/(?:^|\n)\s*(?:import(?!\s+type\b)[^"';]*?from\s*|export[^"';]*?from\s*|import\s*\(\s*)["']([^"']+)["']/g)) {
      const target = resolveImport(path, m[1]);
      if (target && !seen.has(target)) queue.push(target);
    }
  }
  return new Set([...seen].map(rel));
}

const HELPERS = /toFamilyWall\(|fromFamilyWall\(|familyDayKeyOf\(|eventLocalRange\(|eventLocalFirstDay\(|toCalendarEvent\(/;
const DATE_OF_INSTANT = /(new Date|parseISO|formatTime|formatDay|format)\(\s*[\w.?[\]"]*\b(start_at|end_at)\b/;
/** `new Date(x.start_at).getTime()`: a number, compared or sorted, never a day or a clock reading. */
const AS_NUMBER = /new Date\(\s*[\w.?]+\.(start_at|end_at)\s*\)\.getTime\(\)/g;
const DEVICE_ZONE_ARG = /(eventLocalRange|eventLocalFirstDay)\([^()]*,\s*undefined\s*\)|toCalendarEvent\([^()]*,[^()]*,\s*undefined\s*\)/;
const DEVICE_ZONE = /Intl\.DateTimeFormat\(\)\.resolvedOptions\(\)\.timeZone/;
const DEVICE_NOW = /new Date\(\)|Date\.now\(\)|\bisToday\(|\bisTomorrow\(|toLocalDateKey\(\)|\btodayKey\(\)/;
/** A file that reads events to show them. */
const READS_EVENTS = /from "@\/lib\/calendar-event"|from "@\/lib\/home-data"|\buseHomeEvents\(|\buseEvents\(|\bhome\.events\b|\beventLocal(Range|FirstDay)\(/;

/** Files that read events but show no day or time of one. */
const NOT_SCREENS: Record<string, string> = {
  "app/settings/google/page.tsx": "takes sample titles for the person rules, shows no date or time",
  "components/layouts/editor/layout-editor.tsx": "loads Home's data for the widgets it previews; draws no event itself",
  "components/layouts/designed-home.tsx": "loads Home's data for its widgets; draws no event itself",
};

/** Screens that show the family's days and times: check 4 applies to every line. */
const SCREENS = [
  "app/calendar/page.tsx",
  "components/calendar/week-view.tsx",
  "components/calendar/month-view.tsx",
  "lib/calendar-event.ts",
  "lib/calendar-layout.ts",
];

/**
 * Event readers not yet on the family's clock: Home, the screensaver and the
 * widgets follow in the next change of #700. Each still draws in the
 * device's zone, as before.
 */
const PENDING: Record<string, string> = {
  "components/layouts/home-widgets/calendar.tsx": "Home's Calendar: next change",
  "components/layouts/home-widgets/family-members.tsx": "Home: next change",
  "components/layouts/home-widgets/today-strip.tsx": "Home: next change",
  "components/layouts/home-widgets/upcoming-events.tsx": "Home: next change",
  "components/layouts/home-widgets/waste-collection.tsx": "Home: next change",
  "components/layouts/home-widgets/week-overview.tsx": "Home: next change",
  "components/layouts/home-widgets/birthday.tsx": "Home: next change",
  "components/layouts/home-widgets/tasks.tsx": "Home: next change",
  "components/layouts/home-widgets/holidays.tsx": "Home: next change",
  "components/widgets/today-strip.tsx": "Home: next change",
  "components/widgets/upcoming-events.tsx": "Home: next change",
  "components/widgets/week-overview-widget.tsx": "Home: next change",
  "components/widgets/waste-collection-widget.tsx": "Home: next change",
  "components/widgets/family-members.tsx": "Home: next change",
  "hooks/use-home-data.ts": "Home: next change",
  "hooks/use-screensaver-data.ts": "the screensaver: next change",
  "hooks/use-school-days.ts": "school days: next change",
  "lib/home-data.ts": "Home: next change",
  "lib/holiday-entries.ts": "the holiday list's first day: next change",
  "app/dev/home-lists/page.tsx": "a development page for Home",
  "app/dev/home-rest-widgets/page.tsx": "a development page for Home",
};

/** file → line patterns allowed there, each with why. */
const ALLOWED: Record<string, { pattern: RegExp; why: string }[]> = {
  "lib/family-wall-time.ts": [{ pattern: /./, why: "the helpers themselves" }],
  "lib/integration-event-input.ts": [
    { pattern: /const (start|end) = new Date\(body\.(start_at|end_at) !== undefined/, why: "parses an Integration API request on the server; shows nothing" },
  ],
  "lib/school-day-rule.ts": [
    { pattern: /const (start|end) = new Date\(row\.(start_at|end_at)\);/, why: "read with the zone the caller passes (localDayString, lastDayCovered)" },
  ],
  "app/setup/region/page.tsx": [
    { pattern: /: Intl\.DateTimeFormat\(\)\.resolvedOptions\(\)\.timeZone;/, why: "guesses the country from where this device is, for a family that has set no zone" },
  ],
  "lib/all-day.ts": [{ pattern: /./, why: "the helpers themselves; the zone for an all-day row without dates" }],
  "app/calendar/page.tsx": [
    { pattern: /useState\(\{ title: "", location: "", startDate: new Date\(\), endDate: new Date\(\)/, why: "the edit form's empty state; every edit fills it from the event" },
    { pattern: /^\s*(date|endDate): new Date\(\),$/, why: "the new-event form's first state, before the family's zone has loaded; replaced when it arrives" },
    { pattern: /const deviceToday = new Date\(\);/, why: "recognises that first state, to replace it with the family's day" },
  ],
  "components/calendar/week-view.tsx": [
    { pattern: /const now = nowProp \?\? new Date\(\);/, why: "the device's clock only where no family clock is passed" },
  ],
  "components/calendar/month-view.tsx": [
    { pattern: /const now = nowProp \?\? new Date\(\);/, why: "the device's clock only where no family clock is passed" },
  ],
  "components/layouts/home-widgets/calendar.tsx": [
    { pattern: /toCalendarEvent\(row, home\.people, undefined\)/, why: "pending: Home follows in the next change" },
  ],
  "components/layouts/home-widgets/upcoming-events.tsx": [
    { pattern: /eventLocalRange\(event, undefined\)/, why: "pending: Home follows in the next change" },
  ],
  "components/widgets/upcoming-events.tsx": [
    { pattern: /eventLocalRange\(event, undefined\)/, why: "pending: Home follows in the next change" },
  ],
  "components/widgets/family-members.tsx": [
    { pattern: /eventLocalRange\(e, undefined\)/, why: "pending: Home follows in the next change" },
    { pattern: /formatDay\(new Date\(event\.start_at\)/, why: "pending: Home follows in the next change" },
  ],
  "lib/home-data.ts": [{ pattern: /eventLocalRange\(event, undefined\)/, why: "pending: Home follows in the next change" }],
  "lib/holiday-entries.ts": [{ pattern: /eventLocalFirstDay\(event, undefined\)/, why: "pending: the next change" }],
  "hooks/use-screensaver-data.ts": [
    { pattern: /eventLocalRange\(event, undefined\)/, why: "pending: the screensaver follows in the next change" },
    { pattern: /start: new Date\(e\.start_at\),/, why: "pending: the screensaver follows in the next change" },
  ],
  "hooks/use-school-days.ts": [{ pattern: /const timeZone = Intl\.DateTimeFormat\(\)\.resolvedOptions\(\)\.timeZone;/, why: "pending: the next change" }],
  "components/widgets/today-strip.tsx": [
    { pattern: /new Date\(e\.(start_at|end_at)\)/, why: "pending: Home follows in the next change" },
  ],
  "components/layouts/home-widgets/today-strip.tsx": [
    { pattern: /new Date\(e\.(start_at|end_at)/, why: "pending: Home follows in the next change" },
  ],
  "components/widgets/week-overview-widget.tsx": [
    { pattern: /new Date\(e\.(start_at|end_at)\)/, why: "pending: Home follows in the next change" },
  ],
  "components/widgets/waste-collection-widget.tsx": [
    { pattern: /new Date\(event\.start_at\)/, why: "pending: Home follows in the next change" },
  ],
};

function allowed(file: string, line: string): boolean {
  return (ALLOWED[file] ?? []).some((a) => a.pattern.test(line));
}

function violations(files: Set<string>): string[] {
  const out: string[] = [];
  for (const file of files) {
    const text = readFileSync(join(SRC, file), "utf8");
    const screen = SCREENS.includes(file);
    text.split("\n").forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line) || allowed(file, line)) return;
      const at = `${file}:${i + 1}`;
      if (DATE_OF_INSTANT.test(line.replace(AS_NUMBER, "")) && !HELPERS.test(line)) out.push(`${at} makes a Date of an event's instant: ${line.trim()}`);
      if (DEVICE_ZONE_ARG.test(line)) out.push(`${at} draws an event in the device's zone: ${line.trim()}`);
      if (DEVICE_ZONE.test(line)) out.push(`${at} takes the device's zone: ${line.trim()}`);
      if (screen && DEVICE_NOW.test(line)) out.push(`${at} takes now or today from the device's clock: ${line.trim()}`);
    });
  }
  return out;
}

test("browser code turns event instants into days and times only on the family's clock", () => {
  expect(violations(browserFiles())).toEqual([]);
});

test("every screen that reads events is checked, or listed as pending", () => {
  const files = browserFiles();
  const unchecked = [...files].filter(
    (file) => READS_EVENTS.test(readFileSync(join(SRC, file), "utf8")) && !SCREENS.includes(file) && !PENDING[file]
      && !NOT_SCREENS[file]
      && !["lib/all-day.ts", "lib/family-wall-time.ts", "hooks/use-supabase-queries.ts", "hooks/index.ts", "components/calendar/index.ts"].includes(file),
  );
  expect(unchecked).toEqual([]);
});

test("every allowance and every listed file still matches, so the lists cannot rot", () => {
  const unused: string[] = [];
  for (const [file, entries] of Object.entries(ALLOWED)) {
    let text = "";
    try { text = readFileSync(join(SRC, file), "utf8"); } catch { unused.push(`${file}: no such file`); continue; }
    for (const entry of entries) if (!text.split("\n").some((l) => entry.pattern.test(l))) unused.push(`${file}: ${entry.pattern}`);
  }
  for (const file of [...SCREENS, ...Object.keys(PENDING), ...Object.keys(NOT_SCREENS)]) if (!existsSync(join(SRC, file))) unused.push(`${file}: no such file`);
  expect(unused).toEqual([]);
});

test("the screens are browser code, and the import walk finds the calendar's parts", () => {
  const files = browserFiles();
  for (const file of [...SCREENS, "lib/family-wall-time.ts", "hooks/use-family-time.ts", "lib/all-day.ts"]) expect(files.has(file), file).toBe(true);
  expect(files.has("app/api/cron/birthday-reminders/route.ts")).toBe(false);
});

test("the guard catches the old forms", () => {
  const line = (s: string, screen = true) =>
    (DATE_OF_INSTANT.test(s.replace(AS_NUMBER, "")) && !HELPERS.test(s)) || DEVICE_ZONE_ARG.test(s) || DEVICE_ZONE.test(s) || (screen && DEVICE_NOW.test(s));
  expect(line("start: new Date(event.start_at),")).toBe(true);
  expect(line("const end = e.end_at ? new Date(e.end_at) : new Date(e.start_at);")).toBe(true);
  expect(line("time={formatTime(new Date(e.start_at))}")).toBe(true);
  expect(line("time={formatTime(e.start_at)}")).toBe(true);
  expect(line("const start = parseISO(row.start_at);")).toBe(true);
  expect(line("start: eventLocalRange(event, undefined).start,")).toBe(true);
  expect(line("toCalendarEvent(row, home.people, undefined)")).toBe(true);
  expect(line("time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,")).toBe(true);
  expect(line("const now = new Date();")).toBe(true);
  expect(line("const isDayToday = isToday(day);")).toBe(true);
  expect(line("const today = toLocalDateKey();")).toBe(true);
  expect(line("start: toFamilyWall(e.start_at, zone),")).toBe(false);
  expect(line("start: eventLocalRange(event, zone).start,")).toBe(false);
  expect(line("const now = familyTime.now();")).toBe(false);
  // Instants as numbers -- sorted, compared -- are the same in every zone.
  expect(line("const start = Date.parse(row.start_at);")).toBe(false);
  const sorted = ".sort((a, b) => new Date(a.start_at).getTime() - new Date(b.start_at).getTime())";
  expect(DATE_OF_INSTANT.test(sorted.replace(AS_NUMBER, ""))).toBe(false);
});
