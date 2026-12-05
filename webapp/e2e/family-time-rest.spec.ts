import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { familyToday, familyTodayKey, toFamilyWall } from "../src/lib/family-wall-time";
import { getAge, getDaysUntilBirthday, getUpcomingAge, parseBirthdayDate } from "../src/lib/birthday";
import { getPeriodProgress, getRemainingMinutes } from "../src/components/widgets/schedule-widget";
import { getWeekStart } from "../src/hooks/use-meal-planner";
import { serverTimeZone } from "../src/lib/family-time";

/**
 * The timetable, the meals page's week, the birthdays page and the one rule
 * for a family without a zone (#700). A Berlin family, seen from a device
 * whose own clock is somewhere else: what the device's clock would say is
 * spelled out next to what the family's says.
 */

const BERLIN = "Europe/Berlin";
const src = (file: string) => readFileSync(join(__dirname, "..", "src", file), "utf8");

test("the timetable counts the lesson on the family's clock", () => {
  // 06:50 UTC is 07:50 in Berlin, 22:50 the evening before in Los Angeles.
  const now = toFamilyWall("2026-12-04T06:50:00Z", BERLIN);
  const slot = { period: 1, start: "07:45", end: "08:30", subject: "Maths" };
  expect(getRemainingMinutes(slot, now)).toBe(40);
  expect(getPeriodProgress(slot, now)).toBeCloseTo((5 / 45) * 100, 5);
  // The device's clock is no longer asked: the helpers take "now".
  const widget = src("components/widgets/schedule-widget.tsx");
  for (const name of ["getCurrentPeriod(schedule: TimeSlot[], now: Date)", "getPeriodProgress(slot: TimeSlot, now: Date)", "getRemainingMinutes(slot: TimeSlot, now: Date)", "getNextPeriod(schedule: TimeSlot[], now: Date)"]) {
    expect(widget).toContain(name);
  }
  for (const file of ["components/widgets/schedule-widget.tsx", "app/schedule/page.tsx"]) {
    expect(src(file), file).toContain("const currentTime = useMemo(() => toFamilyWall(tick, zone), [tick, zone]);");
  }
  expect(src("components/screensaver-lessons.tsx")).toContain("return useMemo(() => toFamilyWall(tick, zone), [tick, zone]);");
  expect(src("components/layouts/home-widgets/schedule.tsx")).toContain("getRemainingMinutes(slot, day.now)");
});

test("the meals page opens on the family's week", () => {
  // Sunday 23:30 UTC: already Monday 7 December in Berlin, still Sunday in Los Angeles.
  const at = Date.parse("2026-12-06T23:30:00Z");
  expect(getWeekStart(familyToday(BERLIN, at), 1)).toBe("2026-12-07");
  expect(getWeekStart(familyToday("America/Los_Angeles", at), 1)).toBe("2026-11-30");
  expect(familyTodayKey(BERLIN, at)).toBe("2026-12-07");
  const page = src("app/meals/page.tsx");
  expect(page).toContain("const currentDate = pickedDate ?? familyToday(familyZone);");
  expect(page).toContain("const currentWeekStart = getWeekStart(familyToday(familyZone), weekStartsOn);");
  expect(page).toContain("const today = familyTodayKey(familyZone);");
});

test("the birthdays page counts days and ages on the family's day", () => {
  // 23:30 UTC on 4 March is 00:30 on 5 March in Berlin, the afternoon of 4 March in Los Angeles.
  const familyDay = familyToday(BERLIN, Date.parse("2026-03-04T23:30:00Z"));
  const laDay = familyToday("America/Los_Angeles", Date.parse("2026-03-04T23:30:00Z"));
  const born = parseBirthdayDate("2016-03-05");
  expect(getDaysUntilBirthday(born, familyDay)).toBe(0);
  expect(getAge(born, familyDay)).toBe(10);
  expect(getUpcomingAge(born, familyDay)).toBe(10);
  expect(getDaysUntilBirthday(born, laDay)).toBe(1);
  expect(getAge(born, laDay)).toBe(9);
  // Every count on the page is given the family's day.
  const page = src("app/birthdays/page.tsx");
  expect(page).not.toContain("new Date()");
  for (const m of page.matchAll(/\b(getDaysUntilBirthday|getNextBirthday|getAge|getUpcomingAge)\(([^()]*)\)/g)) {
    expect(m[2], m[0]).toMatch(/, familyDay$/);
  }
  for (const m of page.matchAll(/\bhasBirthYear\(([^,()]+), ([^,()]+)/g)) expect(m[2], m[0]).toBe("familyDay");
});

test("a family without a zone: the board, the tasks, the reminders and quiet hours all use the server's zone", () => {
  const hooks = src("hooks/use-family-time.ts");
  // One hook decides; the board's zone is that hook's.
  expect(hooks).toMatch(/export function useFamilyDisplayZone\(\): string \| undefined \{\n\s+return useFamilyTimeZone\(\);\n\}/);
  expect(hooks).toContain('const res = await fetch("/api/time-zone");');
  expect(hooks).toContain("return family ?? (isValidTimeZone(server) ? server : undefined);");
  // The tasks' import still works, and no second copy of the rule exists.
  const mood = src("hooks/use-creature-mood.ts");
  expect(mood).toContain("export { useFamilyTimeZone };");
  expect(mood).not.toContain("function useFamilyTimeZone");
  // The browser's fallback is what the server answers, and what the reminder
  // jobs and quiet hours fall back to.
  expect(src("app/api/time-zone/route.ts")).toContain("return NextResponse.json({ server: serverTimeZone() });");
  expect(src("lib/family-time.ts")).toMatch(/if \(isValidTimeZone\(data\?\.value\)\) return data\.value;\n\s+return serverTimeZone\(\);/);
  // Quiet hours (and, with #802, the birthday and meal-prep reminders).
  expect(src("app/api/cron/process-notifications/route.ts")).toContain("familyTimeZone(");
  // Without TZ the server's zone is the stack's default.
  const saved = process.env.TZ;
  try {
    delete process.env.TZ;
    expect(serverTimeZone()).toBe(BERLIN);
    process.env.TZ = "America/New_York";
    expect(serverTimeZone()).toBe("America/New_York");
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
});
