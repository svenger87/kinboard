import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  dayKeyIn,
  isRecurringTaskDue,
  isTodoOpen,
  isTodoReminderDue,
  monthlyAnchorKey,
  nextMonthlyDueKey,
  recurringDueDayKeys,
  type RecurringFields,
} from "../src/lib/todo-recurrence";
import { monthDay } from "../src/lib/todo-turns";
import { toListItem, LISTS } from "../src/lib/integration-lists";

/**
 * "Monthly" on a plain repeating task is the same date each month, as it is
 * on a tracked or rotating one (lib/todo-turns.ts): the date of the task's
 * due date, else of the day it was made, in the family's zone -- and the
 * month's last day when the month is shorter, back on the 31st where the
 * month has one. It used to be "30 days after the last tick": done on
 * 1 July, due again on 31 July; done on 31 January, due on 2 March.
 *
 * Every case runs in several family zones, and the file runs under any
 * TZ (TZ=America/Los_Angeles and TZ=Asia/Tokyo were tried): the rule reads
 * days in the zone it is given, never the runtime's.
 */

const ZONES = ["Europe/Berlin", "America/Los_Angeles", "Asia/Tokyo", "Pacific/Auckland", "UTC"];

/** The instant at `hh:mm` local time on `day` in `zone`. */
function wall(day: string, zone: string, hh = 12, mm = 0): Date {
  // Start from that wall time read as UTC, then correct by the zone's offset
  // there (twice, so a DST change between the guesses settles).
  const target = Date.parse(`${day}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00Z`);
  let t = target;
  for (let i = 0; i < 2; i++) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(t));
    const get = (type: string) => parts.find((p) => p.type === type)!.value;
    const seen = Date.parse(`${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:00Z`);
    t += target - seen;
  }
  return new Date(t);
}

/** A task made at noon on `made` in `zone`, last done at `doneAt` local time on `done`. */
function task(zone: string, made: string, done: string | null, opts: { due_date?: string | null; doneAt?: [number, number] } = {}): RecurringFields {
  const [hh, mm] = opts.doneAt ?? [18, 0];
  return {
    recurrence: "monthly",
    completed: false,
    created_at: wall(made, zone).toISOString(),
    due_date: opts.due_date ?? null,
    last_completed: done ? wall(done, zone, hh, mm).toISOString() : null,
  };
}

/** The first day from `from` on which the task is due, walking at noon in `zone`. */
function firstDue(todo: RecurringFields, from: string, zone: string, limit = 70): string | null {
  for (let i = 0; i < limit; i++) {
    const day = new Date(Date.parse(`${from}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
    if (isRecurringTaskDue(todo, wall(day, zone), zone)) return day;
  }
  return null;
}

const CASES: { name: string; made: string; done: string; due_date?: string; next: string }[] = [
  { name: "same date next month", made: "2026-03-14", done: "2026-11-14", next: "2026-12-14" },
  { name: "done late: still the month's date, not a month after the tick", made: "2026-03-14", done: "2026-11-20", next: "2026-12-14" },
  { name: "the 31st falls on February's last day", made: "2026-01-31", done: "2027-01-31", next: "2027-02-28" },
  { name: "and comes back on the 31st in March", made: "2026-01-31", done: "2027-02-28", next: "2027-03-31" },
  { name: "the 31st on April's 30th", made: "2026-01-31", done: "2027-03-31", next: "2027-04-30" },
  { name: "the 30th on 29 February in a leap year", made: "2027-11-30", done: "2028-01-30", next: "2028-02-29" },
  { name: "the 29th on 28 February outside one", made: "2026-11-29", done: "2027-01-29", next: "2027-02-28" },
  { name: "the 29th on 29 February in a leap year", made: "2027-11-29", done: "2028-01-29", next: "2028-02-29" },
  { name: "across the year end", made: "2026-05-15", done: "2026-12-15", next: "2027-01-15" },
  { name: "across the spring DST change", made: "2026-01-29", done: "2027-02-28", next: "2027-03-29" },
  { name: "across the autumn DST change", made: "2026-01-02", done: "2026-10-02", next: "2026-11-02" },
  { name: "a due date sets the date, not the day it was made", made: "2026-03-14", due_date: "2026-03-31", done: "2026-11-30", next: "2026-12-31" },
  { name: "ticked before its date: the date still comes round", made: "2026-03-14", done: "2026-11-10", next: "2026-11-14" },
];

for (const zone of ZONES) {
  test.describe(`monthly in ${zone}`, () => {
    for (const c of CASES) {
      test(c.name, () => {
        const todo = task(zone, c.made, c.done, { due_date: c.due_date });
        expect(nextMonthlyDueKey(todo, zone)).toBe(c.next);
        expect(firstDue(todo, c.done, zone)).toBe(c.next);
        // Not before it, and open then, as the badge and the list count it.
        const before = new Date(Date.parse(`${c.next}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
        if (before > c.done) expect(isTodoOpen(todo, wall(before, zone, 23, 59), zone)).toBe(false);
        expect(isTodoOpen(todo, wall(c.next, zone, 0, 1), zone)).toBe(true);
        // The calendar's markers are the same days.
        expect(recurringDueDayKeys(todo, c.done, c.done, c.next, zone).at(-1)).toBe(c.next);
      });
    }

    test("done late in the evening: the family's day counts, not the screen's", () => {
      // Done at 23:30 on the 14th in the family's zone, which is the 15th in
      // UTC for the zones west of it and the 14th or 15th elsewhere.
      const todo = task(zone, "2026-03-14", "2026-11-14", { doneAt: [23, 30] });
      expect(nextMonthlyDueKey(todo, zone)).toBe("2026-12-14");
      expect(isRecurringTaskDue(todo, wall("2026-12-14", zone, 0, 5), zone)).toBe(true);
      expect(isRecurringTaskDue(todo, wall("2026-12-13", zone, 23, 55), zone)).toBe(false);
    });

    test("never done: due now, as every repeating task is", () => {
      const todo = task(zone, "2026-03-14", null);
      expect(isRecurringTaskDue(todo, wall("2026-03-20", zone), zone)).toBe(true);
      expect(nextMonthlyDueKey(todo, zone)).toBeNull();
    });

    test("a year of monthly dates from the 31st, done on each", () => {
      const todo = task(zone, "2026-01-31", "2026-01-31");
      expect(recurringDueDayKeys(todo, "2026-02-01", "2026-02-01", "2026-12-31", zone)).toEqual([
        "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31", "2026-06-30", "2026-07-31",
        "2026-08-31", "2026-09-30", "2026-10-31", "2026-11-30", "2026-12-31",
      ]);
    });

    test("the reminder names it on the family's day, not the server's", () => {
      const todo = task(zone, "2026-03-14", "2026-11-14");
      expect(isTodoReminderDue(todo, wall("2026-12-14", zone, 8, 0), zone)).toBe(true);
      expect(isTodoReminderDue(todo, wall("2026-12-13", zone, 8, 0), zone)).toBe(false);
      // A one-off: due on its date in the family's zone.
      const once = { recurrence: "once", completed: false, due_date: "2026-12-14" };
      expect(isTodoReminderDue(once, wall("2026-12-14", zone, 0, 30), zone)).toBe(true);
      expect(isTodoReminderDue(once, wall("2026-12-13", zone, 23, 30), zone)).toBe(false);
      expect(isTodoReminderDue({ ...once, completed: true }, wall("2026-12-20", zone), zone)).toBe(false);
    });
  });
}

test("plain monthly dates are the tracked tasks' dates", () => {
  // Same anchor, same month: the plain rule and lib/todo-turns.ts agree,
  // on every day of the month as anchor, for two years from it.
  for (let d = 1; d <= 31; d++) {
    const anchor = `2027-01-${String(d).padStart(2, "0")}`;
    const todo = { recurrence: "monthly", due_date: anchor, last_completed: wall(anchor, "UTC").toISOString() };
    const keys = recurringDueDayKeys(todo, anchor, anchor, "2029-01-31", "UTC");
    expect(keys).toEqual(Array.from({ length: 24 }, (_, k) => monthDay(anchor, k + 1)));
  }
});

test("a weekly or daily task still counts days from its last tick", () => {
  const zone = "Europe/Berlin";
  const weekly = { recurrence: "weekly", last_completed: wall("2026-12-03", zone, 20).toISOString(), created_at: wall("2026-01-01", zone).toISOString() };
  expect(isRecurringTaskDue(weekly, wall("2026-12-09", zone), zone)).toBe(false);
  expect(isRecurringTaskDue(weekly, wall("2026-12-10", zone), zone)).toBe(true);
});

test("the anchor: due date, else the day it was made in the family's zone", () => {
  const made = "2026-03-14T23:30:00Z"; // 14 March in Los Angeles, 15 March in Tokyo
  expect(monthlyAnchorKey({ created_at: made }, "America/Los_Angeles")).toBe("2026-03-14");
  expect(monthlyAnchorKey({ created_at: made }, "Asia/Tokyo")).toBe("2026-03-15");
  expect(monthlyAnchorKey({ created_at: made, due_date: "2026-04-30" }, "Asia/Tokyo")).toBe("2026-04-30");
  expect(monthlyAnchorKey({}, "UTC")).toBeNull();
  expect(dayKeyIn(new Date(made), "Asia/Tokyo")).toBe("2026-03-15");
});

test("the Integration API and assistants read monthly by the same date", () => {
  const def = LISTS.tasks;
  const row = {
    id: "t1", title: "Rent", completed: false, due_date: "2026-03-31", recurrence: "monthly",
    created_at: "2026-03-01T10:00:00Z", last_completed: "2026-11-30T10:00:00Z", last_completed_day: "2026-11-30",
  };
  // 30 days after 30 November is 30 December; the date is the 31st.
  expect(toListItem(def, row, { now: wall("2026-12-30", "Europe/Berlin"), timeZone: "Europe/Berlin" }).status).toBe("completed");
  expect(toListItem(def, row, { now: wall("2026-12-31", "Europe/Berlin"), timeZone: "Europe/Berlin" }).status).toBe("needs_action");
});

test("nothing works a plain monthly task out as 30 days any more", () => {
  const read = (file: string) => readFileSync(join(process.cwd(), file), "utf8");
  expect(read("src/app/todos/page.tsx")).not.toContain("30 * 24 * 60 * 60 * 1000");
  expect(read("src/app/todos/page.tsx")).toContain("nextMonthlyDueKey(todo, timeZone)");
  expect(read("src/app/api/cron/todo-reminders/route.ts")).not.toMatch(/monthly:\s*30/);
});
