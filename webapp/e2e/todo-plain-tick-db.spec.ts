import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import {
  acquireWholeDatabase,
  releaseWholeDatabase,
  dbContainer,
  SKIP_WITHOUT_DATABASE,
} from "./whole-database";
import { isRecurringTaskDue } from "../src/lib/todo-recurrence";

/**
 * migrations/117_todo_plain_tick.sql against a real database. A weekly chore
 * worth points could be ticked every day and paid each time. Now any tick
 * counts as done, and a tick pays only when a full period has passed since
 * the task's last PAID tick -- a week, for a weekly one -- measured from the
 * awards, which the browser cannot write, and on the family's today, never a
 * day a screen sent. Tasks that take turns or track, and one-offs, are as
 * before. A family that ticks whenever the list says the task is due is paid
 * each time; that is checked case by case against lib/todo-recurrence.ts.
 * Ticks and edits run as a screen does: the browser's role, with its family
 * claim.
 */

function psql(sql: string): string {
  return execFileSync(
    "docker",
    ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-v", "ON_ERROR_STOP=1"],
    { encoding: "utf8", input: sql },
  ).trim();
}

/**
 * Applied before every test, inside the lock: 083 too, whose record_todo_points
 * pays these ticks -- todo-turns-db.spec.ts re-applies 066's older one. Both
 * idempotent; a stack applies them at boot, in name order.
 */
function applyMigration(): void {
  for (const file of ["083_todo_done_by.sql", "117_todo_plain_tick.sql"]) {
    execFileSync("bash", ["-c",
      `docker exec -i ${dbContainer()} psql -U postgres -d postgres -q -v ON_ERROR_STOP=1 < webapp/docker/migrations/${file}`],
      { cwd: process.cwd().replace(/\/webapp$/, ""), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  }
}

test.skip(SKIP_WITHOUT_DATABASE, "no database container reachable, and no FAMILY_CODE promising a stack");
test.beforeEach(async () => {
  await acquireWholeDatabase();
  applyMigration();
});
test.afterEach(releaseWholeDatabase);

const families: string[] = [];
interface Family { id: string; mira: string; jonas: string }

function makeFamily(): Family {
  const id = psql(`INSERT INTO families (name, join_code) VALUES ('plain-tick-test', 'PT' || upper(substr(md5(random()::text), 1, 8))) RETURNING id;`);
  families.push(id);
  psql(`INSERT INTO settings (family_id, key, value) VALUES ('${id}', 'timezone', '"UTC"');`);
  const person = (name: string) =>
    psql(`INSERT INTO people (family_id, name, color, is_child) VALUES ('${id}', '${name}', '#123456', true) RETURNING id;`);
  return { id, mira: person("Mira"), jonas: person("Jonas") };
}

test.afterAll(async () => {
  await acquireWholeDatabase();
  try {
    for (const id of families) {
      psql(`BEGIN; SELECT set_config('kinboard.hard_delete', 'on', true); DELETE FROM families WHERE id = '${id}'; COMMIT;`);
    }
  } finally {
    releaseWholeDatabase();
  }
});

/** The statement as a screen's token runs it: the browser role and its family claim. */
function asScreen(family: string, sql: string): { ok: boolean; out: string } {
  try {
    const out = psql(`BEGIN;
      SELECT set_config('request.jwt.claims', '{"family_id":"${family}","role":"authenticated"}', true) IS NULL;
      SET LOCAL ROLE authenticated;
      ${sql}
      COMMIT;`);
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: String((e as { stderr?: string }).stderr ?? e) };
  }
}

/** A tick as the task page sends it, from a screen: now, and the day. */
function tick(todo: string): void {
  const family = psql(`SELECT family_id FROM todos WHERE id = '${todo}';`);
  const write = asScreen(family, `UPDATE todos SET last_completed = now(), last_completed_day = (now() AT TIME ZONE 'UTC')::date WHERE id = '${todo}';`);
  if (!write.ok) throw new Error(write.out);
}

/**
 * A day goes by: everything the task remembers moves a day back, as the
 * system (todo-turns-db.spec.ts's passDays) -- the awards' keys with it. The
 * points trigger takes the moved day for a tick and pays it; that award, made
 * in this transaction, is not one.
 */
function passDay(todo: string): void {
  psql(`BEGIN; SELECT set_config('kinboard.todo_system', 'on', true);
    UPDATE todos SET last_completed = last_completed - INTERVAL '1 day', last_completed_day = last_completed_day - 1,
           created_at = created_at - INTERVAL '1 day' WHERE id = '${todo}';
    DELETE FROM todo_point_awards WHERE todo_id = '${todo}' AND created_at = now();
    UPDATE todo_point_awards SET completion_key = 'moving:' || (completion_key::date - 1)::text
     WHERE todo_id = '${todo}' AND completion_key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$';
    UPDATE todo_point_awards SET completion_key = substr(completion_key, 8) WHERE todo_id = '${todo}' AND completion_key LIKE 'moving:%';
    COMMIT;`);
}

/** The days awarded, as days before today (0 = today), oldest first. */
const awardedDaysAgo = (todo: string) =>
  psql(`SELECT coalesce(string_agg(((now() AT TIME ZONE 'UTC')::date - completion_key::date)::text, ',' ORDER BY completion_key), '')
          FROM todo_point_awards WHERE todo_id = '${todo}';`);
const awards = (todo: string) => Number(psql(`SELECT count(*) FROM todo_point_awards WHERE todo_id = '${todo}';`));

/** Days before today (0 = today) of the ticks the task log holds, oldest first. */
const loggedDaysAgo = (todo: string) =>
  psql(`SELECT count(*) FROM todo_events WHERE todo_id = '${todo}' AND kind = 'completed';`);
const lastDoneDaysAgo = (todo: string) =>
  psql(`SELECT (now() AT TIME ZONE 'UTC')::date - last_completed_day FROM todos WHERE id = '${todo}';`);

/** Ticks on the given days of a run of `days` days (day 0 first); returns the paid days, as days of the run. */
function run(todo: string, days: number, tickOn: (day: number) => boolean): number[] {
  for (let day = 0; day < days; day++) {
    if (day > 0) passDay(todo);
    if (tickOn(day)) tick(todo);
  }
  const ago = awardedDaysAgo(todo);
  return ago === "" ? [] : ago.split(",").map((d) => days - 1 - Number(d));
}

const weekly = (f: Family, title = "Hoover") =>
  psql(`INSERT INTO todos (family_id, title, recurrence, person_id, points) VALUES ('${f.id}', '${title}', 'weekly', '${f.mira}', 5) RETURNING id;`);

test("a weekly chore ticked every day for three weeks: every tick counts, days 0, 7 and 14 pay", () => {
  const f = makeFamily();
  const todo = weekly(f);
  expect(run(todo, 21, () => true)).toEqual([0, 7, 14]);
  // Each tick is done and logged; the last was today.
  expect(lastDoneDaysAgo(todo)).toBe("0");
  expect(loggedDaysAgo(todo)).toBe("21");
});

test("an early tick counts as done and pays nothing; the next pay is a week after the last one", () => {
  const f = makeFamily();
  // Paid day 0; early on 3; a week since the pay on 7: paid; 10 and 13 under a week since 7; 14 paid.
  expect(run(weekly(f, "A"), 15, (d) => [0, 3, 7, 10, 13, 14].includes(d))).toEqual([0, 7, 14]);
  // Paid day 0, early on 6 (the list then says due on 13), nothing between: 13 pays.
  expect(run(weekly(f, "B"), 14, (d) => [0, 6, 13].includes(d))).toEqual([0, 13]);
  // Paid day 0, early on 6, again on 7: 7 pays (a week since 0), 13 does not.
  expect(run(weekly(f, "C"), 14, (d) => [0, 6, 7, 13].includes(d))).toEqual([0, 7]);
});

test("an early tick is accepted, on the family's today, and logged", () => {
  const f = makeFamily();
  const todo = weekly(f);
  tick(todo);
  passDay(todo);
  passDay(todo);
  tick(todo);
  expect(lastDoneDaysAgo(todo)).toBe("0");
  expect(loggedDaysAgo(todo)).toBe("2");
  expect(awardedDaysAgo(todo)).toBe("2");
});

test("a daily chore ticked twice in a day pays once that day, and again the next", () => {
  const f = makeFamily();
  const todo = psql(`INSERT INTO todos (family_id, title, recurrence, person_id, points) VALUES ('${f.id}', 'Cat', 'daily', '${f.mira}', 2) RETURNING id;`);
  tick(todo);
  tick(todo);
  expect(awards(todo)).toBe(1);
  passDay(todo);
  tick(todo);
  tick(todo);
  expect(awardedDaysAgo(todo)).toBe("1,0");
});

test("an early tick records who did it, and pays nobody", () => {
  const f = makeFamily();
  const todo = weekly(f, "Bins");
  const by = (who: string) => asScreen(f.id, `UPDATE todos SET last_completed = now(), done_by = '${who}' WHERE id = '${todo}';`);
  expect(by(f.jonas).ok).toBe(true);
  passDay(todo);
  expect(by(f.mira).ok).toBe(true);
  expect(psql(`SELECT (SELECT name FROM people WHERE id = last_completed_by) FROM todos WHERE id = '${todo}';`)).toBe("Mira");
  expect(psql(`SELECT string_agg((SELECT name FROM people WHERE id = person_id), ',') FROM todo_point_awards WHERE todo_id = '${todo}';`)).toBe("Jonas");
});

test("picked weekdays: after a paid tick, a tick before the next picked day counts and pays nothing", () => {
  const f = makeFamily();
  const code = (offset: number) =>
    psql(`SELECT (ARRAY['SU','MO','TU','WE','TH','FR','SA'])[extract(dow FROM (now() AT TIME ZONE 'UTC')::date + ${offset})::int + 1];`);
  // Only the weekday three days from now. Never paid: the first tick pays.
  const later = psql(`INSERT INTO todos (family_id, title, recurrence, person_id, points) VALUES ('${f.id}', 'Piano', 'days:${code(3)}', '${f.mira}', 4) RETURNING id;`);
  tick(later);
  passDay(later);
  tick(later); // no picked day since yesterday's pay
  expect(lastDoneDaysAgo(later)).toBe("0");
  expect(awardedDaysAgo(later)).toBe("1");
  // Today's weekday: paid once today, however often ticked. (A later week's
  // day pays again: "the pay rule, case by case".)
  const today = psql(`INSERT INTO todos (family_id, title, recurrence, person_id, points) VALUES ('${f.id}', 'Swim', 'days:${code(0)}', '${f.mira}', 4) RETURNING id;`);
  tick(today);
  tick(today);
  expect(awardedDaysAgo(today)).toBe("0");
});

test("moving a plain task's last tick back, or clearing it, takes back no points and opens no window", () => {
  const f = makeFamily();
  const todo = weekly(f);
  tick(todo); // paid
  passDay(todo);
  tick(todo); // early, unpaid
  for (const write of ["last_completed = NULL", "last_completed = now() - INTERVAL '30 days'"]) {
    expect(asScreen(f.id, `UPDATE todos SET ${write} WHERE id = '${todo}';`), write).toMatchObject({ ok: true });
    expect(awardedDaysAgo(todo), write).toBe("1");
  }
  tick(todo);
  expect(awardedDaysAgo(todo)).toBe("1");
});

test("a write that is not a tick cannot move the day a tick is paid for", () => {
  const f = makeFamily();
  const todo = psql(`INSERT INTO todos (family_id, title, recurrence, person_id, points) VALUES ('${f.id}', 'Plants', 'weekly', '${f.mira}', 3) RETURNING id;`);
  tick(todo);
  psql(`UPDATE todos SET last_completed_day = last_completed_day + 1 WHERE id = '${todo}';`);
  psql(`UPDATE todos SET last_completed_day = last_completed_day + 2, title = 'Water the plants' WHERE id = '${todo}';`);
  expect(awards(todo)).toBe(1);
  expect(psql(`SELECT (now() AT TIME ZONE 'UTC')::date - last_completed_day FROM todos WHERE id = '${todo}';`)).toBe("0");
});

test("a tick keeps the family's day, whatever day the screen sent", () => {
  const f = makeFamily();
  const todo = psql(`INSERT INTO todos (family_id, title, recurrence, person_id, points) VALUES ('${f.id}', 'Bed', 'daily', '${f.mira}', 1) RETURNING id;`);
  psql(`UPDATE todos SET last_completed = now(), last_completed_day = (now() AT TIME ZONE 'UTC')::date + 5 WHERE id = '${todo}';`);
  expect(awardedDaysAgo(todo)).toBe("0");
});

test("taking turns and tracked tasks are as before: a second tick changes nothing, an un-tick takes the points back once", () => {
  const f = makeFamily();
  const todo = psql(`INSERT INTO todos (family_id, title, recurrence, rotation_person_ids, track_completion, points)
    VALUES ('${f.id}', 'Dishes', 'daily', ARRAY['${f.mira}', '${f.jonas}']::uuid[], true, 3) RETURNING id;`);
  tick(todo);
  tick(todo);
  expect(awards(todo)).toBe(1);
  psql(`UPDATE todos SET last_completed = NULL WHERE id = '${todo}';`);
  expect(awards(todo)).toBe(0);
  psql(`UPDATE todos SET last_completed = NULL WHERE id = '${todo}';`);
  expect(awards(todo)).toBe(0);
  tick(todo);
  expect(awards(todo)).toBe(1);
});

test("a one-off is as before: ticked pays, un-ticked takes it back, once each", () => {
  const f = makeFamily();
  const todo = psql(`INSERT INTO todos (family_id, title, person_id, points) VALUES ('${f.id}', 'Room', '${f.mira}', 6) RETURNING id;`);
  psql(`UPDATE todos SET completed = true WHERE id = '${todo}';`);
  psql(`UPDATE todos SET completed = true WHERE id = '${todo}';`);
  expect(awards(todo)).toBe(1);
  psql(`UPDATE todos SET completed = false WHERE id = '${todo}';`);
  psql(`UPDATE todos SET completed = false WHERE id = '${todo}';`);
  expect(awards(todo)).toBe(0);
});

test("a screen's ticks, as the browser's role, pay once", () => {
  const f = makeFamily();
  const todo = psql(`INSERT INTO todos (family_id, title, recurrence, person_id, points) VALUES ('${f.id}', 'Hoover', 'weekly', '${f.mira}', 5) RETURNING id;`);
  const screenTick = () => asScreen(f.id, `UPDATE todos SET last_completed = now(), last_completed_day = (now() AT TIME ZONE 'UTC')::date WHERE id = '${todo}';`);
  expect(screenTick()).toMatchObject({ ok: true });
  expect(screenTick()).toMatchObject({ ok: true });
  expect(awardedDaysAgo(todo)).toBe("0");
  // The helper that reads awards is the server's, not the browser's.
  expect(asScreen(f.id, `SELECT public.todo_last_award_day('${todo}');`).ok).toBe(false);
});

test("a tick in the same write as a change to how the task repeats is refused", () => {
  const f = makeFamily();
  const todo = psql(`INSERT INTO todos (family_id, title, recurrence, person_id, points) VALUES ('${f.id}', 'Hoover', 'weekly', '${f.mira}', 5) RETURNING id;`);
  tick(todo);
  for (const change of [
    "recurrence = 'daily'",
    "track_completion = true",
    `rotation_person_ids = ARRAY['${f.mira}', '${f.jonas}']::uuid[]`,
    "due_date = (now() AT TIME ZONE 'UTC')::date",
    "created_at = now() - INTERVAL '3 days'",
  ]) {
    const write = asScreen(f.id, `UPDATE todos SET ${change}, last_completed = now() + INTERVAL '1 second',
      last_completed_day = (now() AT TIME ZONE 'UTC')::date + 3 WHERE id = '${todo}';`);
    expect(write.ok, change).toBe(false);
    expect(write.out, change).toMatch(/a tick cannot change how the task repeats/);
  }
  expect(awardedDaysAgo(todo)).toBe("0");
});

test("switching the repetition away and back, or moving the last tick back, does not open the window again", () => {
  const f = makeFamily();
  const todo = psql(`INSERT INTO todos (family_id, title, recurrence, person_id, points) VALUES ('${f.id}', 'Hoover', 'weekly', '${f.mira}', 5) RETURNING id;`);
  tick(todo);
  passDay(todo);
  // Each its own write, as the browser's role may send them.
  for (const write of [
    "recurrence = 'daily'",
    "last_completed = '2000-01-01T00:00:00Z'",
    "last_completed_day = '2000-01-01'",
    "recurrence = 'weekly'",
  ]) {
    expect(asScreen(f.id, `UPDATE todos SET ${write} WHERE id = '${todo}';`), write).toMatchObject({ ok: true });
  }
  tick(todo);
  // Paid yesterday, weekly: not again until six more days have passed.
  expect(awardedDaysAgo(todo)).toBe("1");
  for (let day = 2; day <= 7; day++) {
    passDay(todo);
    tick(todo);
  }
  expect(awardedDaysAgo(todo)).toBe("7,0");
});

test("a screen cannot move the day of a task that takes turns, either, without a tick", () => {
  const f = makeFamily();
  const todo = psql(`INSERT INTO todos (family_id, title, recurrence, rotation_person_ids, track_completion, points)
    VALUES ('${f.id}', 'Dishes', 'daily', ARRAY['${f.mira}', '${f.jonas}']::uuid[], true, 3) RETURNING id;`);
  tick(todo);
  expect(asScreen(f.id, `UPDATE todos SET last_completed_day = last_completed_day + 1 WHERE id = '${todo}';`)).toMatchObject({ ok: true });
  expect(psql(`SELECT (now() AT TIME ZONE 'UTC')::date - last_completed_day FROM todos WHERE id = '${todo}';`)).toBe("0");
  expect(awardedDaysAgo(todo)).toBe("0");
});

test("a backdated tick sent with a day still to come takes no award and keeps the day", () => {
  const f = makeFamily();
  const todo = psql(`INSERT INTO todos (family_id, title, recurrence, person_id, points) VALUES ('${f.id}', 'Bed', 'daily', '${f.mira}', 1) RETURNING id;`);
  tick(todo); // paid today
  const forged = asScreen(f.id, `UPDATE todos SET last_completed = now() - INTERVAL '30 days',
    last_completed_day = (now() AT TIME ZONE 'UTC')::date + 3 WHERE id = '${todo}';`);
  expect(forged).toMatchObject({ ok: true });
  expect(awardedDaysAgo(todo)).toBe("0");
  expect(lastDoneDaysAgo(todo)).toBe("0");
  // A real tick the next day, sent with a day still to come, is for today.
  passDay(todo);
  expect(asScreen(f.id, `UPDATE todos SET last_completed = now(), last_completed_day = (now() AT TIME ZONE 'UTC')::date + 5 WHERE id = '${todo}';`))
    .toMatchObject({ ok: true });
  expect(awardedDaysAgo(todo)).toBe("1,0");
  expect(lastDoneDaysAgo(todo)).toBe("0");
});

test("moving a monthly task's due date to today does not pay a second tick in the month", () => {
  const f = makeFamily();
  const todo = psql(`INSERT INTO todos (family_id, title, recurrence, person_id, points, due_date)
    VALUES ('${f.id}', 'Car', 'monthly', '${f.mira}', 8, (now() AT TIME ZONE 'UTC')::date - 10) RETURNING id;`);
  tick(todo);
  passDay(todo); // paid yesterday
  expect(asScreen(f.id, `UPDATE todos SET due_date = (now() AT TIME ZONE 'UTC')::date WHERE id = '${todo}';`)).toMatchObject({ ok: true });
  tick(todo);
  expect(awardedDaysAgo(todo)).toBe("1");
  expect(lastDoneDaysAgo(todo)).toBe("0");
});

test("writing the day a task was made does not pay a second tick in the month", () => {
  const f = makeFamily();
  const todo = psql(`INSERT INTO todos (family_id, title, recurrence, person_id, points) VALUES ('${f.id}', 'Car', 'monthly', '${f.mira}', 8) RETURNING id;`);
  tick(todo);
  passDay(todo); // paid yesterday
  expect(asScreen(f.id, `UPDATE todos SET created_at = now() WHERE id = '${todo}';`)).toMatchObject({ ok: true });
  tick(todo);
  expect(awardedDaysAgo(todo)).toBe("1");
});

test("picked weekdays changed after a paid tick: never two the same day; the new days count from the last pay", () => {
  const f = makeFamily();
  const code = psql(`SELECT (ARRAY['SU','MO','TU','WE','TH','FR','SA'])[extract(dow FROM (now() AT TIME ZONE 'UTC')::date)::int + 1];`);
  const todo = psql(`INSERT INTO todos (family_id, title, recurrence, person_id, points) VALUES ('${f.id}', 'Piano', 'days:${code}', '${f.mira}', 4) RETURNING id;`);
  tick(todo);
  expect(asScreen(f.id, `UPDATE todos SET recurrence = 'days:MO,TU,WE,TH,FR,SA,SU' WHERE id = '${todo}';`)).toMatchObject({ ok: true });
  tick(todo);
  expect(awardedDaysAgo(todo)).toBe("0");
  passDay(todo);
  tick(todo);
  expect(awardedDaysAgo(todo)).toBe("1,0");
});

test("the pay rule, case by case", () => {
  // [repetition, last paid, paid this Monday-to-Sunday week, today, pays]. 2027-01-04 is a Monday.
  const table: [string, string | null, number, string, boolean][] = [
    ["weekly", null, 0, "2027-01-04", true],
    ["weekly", "2027-01-04", 0, "2027-01-04", false],
    ["weekly", "2027-01-04", 0, "2027-01-10", false],
    ["weekly", "2027-01-04", 0, "2027-01-11", true],
    ["daily", "2027-01-04", 0, "2027-01-04", false],
    ["daily", "2027-01-04", 0, "2027-01-05", true],
    ["biweekly", "2027-01-04", 0, "2027-01-17", false],
    ["biweekly", "2027-01-04", 0, "2027-01-18", true],
    ["monthly", "2027-01-15", 0, "2027-02-14", false],
    ["monthly", "2027-01-15", 0, "2027-02-15", true],
    ["monthly", "2027-01-31", 0, "2027-02-27", false],
    ["monthly", "2027-01-31", 0, "2027-02-28", true],
    ["monthly", "2027-02-28", 0, "2027-03-27", false],
    ["monthly", "2027-02-28", 0, "2027-03-28", true],
    ["monthly", "2028-01-31", 0, "2028-02-29", true],
    ["monthly", "2027-12-31", 0, "2028-01-30", false],
    ["monthly", "2027-12-31", 0, "2028-01-31", true],
    ["days:MO", "2027-01-04", 1, "2027-01-10", false],
    ["days:MO", "2027-01-04", 0, "2027-01-11", true],
    ["days:MO", "2027-01-04", 0, "2027-01-13", true],
    ["days:MO,WE", "2027-01-04", 1, "2027-01-05", false],
    ["days:MO,WE", "2027-01-04", 1, "2027-01-06", true],
    ["days:MO,WE", "2027-01-06", 2, "2027-01-08", false],
    // Days changed after a Monday pay (one paid this week).
    ["days:MO,TU,WE,TH,FR,SA,SU", "2027-01-04", 1, "2027-01-05", true],
    ["days:TU", "2027-01-04", 1, "2027-01-05", false],
    ["days:SU", "2027-01-04", 1, "2027-01-05", false],
    ["days:SU", "2027-01-04", 1, "2027-01-10", false],
    ["days:SU", "2027-01-04", 0, "2027-01-11", true],
    // A Sunday chore done a day late, on Monday: that week has had its pay.
    ["days:SU", "2027-01-11", 1, "2027-01-17", false],
    ["days:SU", "2027-01-11", 0, "2027-01-18", true],
    ["days:", null, 0, "2027-01-04", true],
    ["days:", "2027-01-04", 0, "2027-01-20", false],
    ["yearly", null, 0, "2027-01-04", true],
    ["yearly", "2027-01-04", 0, "2028-01-04", false],
    ["once", null, 0, "2027-01-04", false],
  ];
  const rows = table.map(([r, l, w, t]) => `('${r}', ${l ? `'${l}'::date` : "NULL::date"}, ${w}, '${t}'::date)`);
  const got = psql(`SELECT string_agg(public.todo_plain_pays(r, l, w, t)::text, ',' ORDER BY n)
    FROM (SELECT row_number() OVER () AS n, * FROM (VALUES ${rows.join(",")}) AS v(r, l, w, t)) x;`).split(",");
  expect(table.filter((row, i) => (got[i] === "true") !== row[4])).toEqual([]);
});

test("a family that ticks whenever the list says due is paid for each of those ticks", () => {
  // [repetition, last done and paid, made, due date, today]
  const cases: [string, string, string, string | null, string][] = [];
  const days = ["2027-01-28", "2027-01-31", "2027-02-01", "2027-02-27", "2027-02-28", "2027-03-01", "2027-03-30", "2027-03-31",
    "2028-02-28", "2028-02-29", "2028-03-29", "2026-12-24", "2026-12-31"];
  for (const recurrence of ["daily", "weekly", "biweekly", "monthly", "days:MO,WE,FR", "days:SA", "days:", "yearly"]) {
    for (const last of ["2026-12-24", "2026-12-31", "2027-01-31", "2027-02-28", "2028-01-29", "2028-01-31"]) {
      for (const [made, due] of [["2026-01-31", null], ["2026-06-15", "2026-11-30"], ["2026-12-24", null], ["2026-03-28", null]] as const) {
        for (const today of days) {
          if (today < last || last < made) continue;
          cases.push([recurrence, last, made, due, today]);
        }
      }
    }
  }
  const rows = cases.map(([r, l, , , t]) => `('${r}', '${l}'::date, '${t}'::date)`);
  const pays = psql(`SELECT string_agg(public.todo_plain_pays(r, l, 0, t)::text, ',' ORDER BY n)
    FROM (SELECT row_number() OVER () AS n, * FROM (VALUES ${rows.join(",")}) AS v(r, l, t)) x;`).split(",");
  const noon = (day: string) => new Date(`${day}T12:00:00Z`);
  const disagree = cases.filter(([recurrence, last, made, due, today], i) => {
    const listDue = isRecurringTaskDue(
      { recurrence, last_completed: noon(last).toISOString(), created_at: noon(made).toISOString(), due_date: due },
      noon(today),
      "UTC",
    );
    const paid = pays[i] === "true";
    if (recurrence !== "monthly") return paid !== listDue;
    // Monthly: the pay counts a month from the last pay's day of the month,
    // the list from the task's date. Last paid on that date, the two are the
    // same rule; on the last day of a month too short for the date (paid 28
    // February for the 31st), every tick the list calls due pays. Last paid
    // on another day -- a first tick, or a late one -- the next pay is a
    // month after that pay, which the list does not know.
    const dateDay = noon(due ?? made).getUTCDate();
    const lastDate = noon(last);
    const lastDay = lastDate.getUTCDate();
    const monthEnd = new Date(Date.UTC(lastDate.getUTCFullYear(), lastDate.getUTCMonth() + 1, 0)).getUTCDate();
    if (lastDay === dateDay) return paid !== listDue;
    if (lastDay === monthEnd && dateDay > monthEnd) return listDue && !paid;
    return false;
  });
  expect(disagree).toEqual([]);
  expect(cases.length).toBeGreaterThan(1000);
});
