import { test, expect } from "@playwright/test";
import { processAllowance, type PocketMoneyClient } from "../src/lib/pocket-money/runs";
import { nextAllowanceDate, movedDayWaitDays } from "../src/lib/pocket-money/allowance";

/**
 * The allowance cron run hour by hour over a few months, with a parent
 * moving the pay day half-way, against a fake table that books what the
 * cron pays (lib/pocket-money/runs.ts). Pins three things:
 *
 *   - after the pay day moves, nothing is paid until more than half the
 *     interval has passed since the last pay (a fortnightly allowance paid
 *     on Monday 30 November 2026 was paid again on Tuesday 1 December when
 *     the day moved there);
 *   - a moved day that comes sooner waits for its next occurrence, and the
 *     cadence after it is the usual one;
 *   - the "next allowance" date (lib/pocket-money/allowance.ts) names, at
 *     every hour, the day the cron then really pays.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const day = (d: Date | string) => new Date(d).toISOString().slice(0, 10);

interface Account {
  id: string;
  family_id: string;
  weekly_allowance_cents: number;
  allowance_interval_days: number;
  allowance_day_of_week: number;
  last_allowance_at: string | null;
}

/** A pocket_money_accounts table the cron reads, and pay_pocket_money_allowance books into. */
function bank(account: Account) {
  const paid: string[] = [];
  const paidAt: number[] = [];
  let now = new Date(0);
  const client: PocketMoneyClient = {
    from() {
      const filters: Record<string, unknown> = {};
      const chain = {
        select() { return chain; },
        eq(c: string, v: unknown) { filters[c] = v; return chain; },
        gt() { return chain; },
        is() { return chain; },
        then(resolve: (v: unknown) => void) {
          const rows = account.allowance_day_of_week === filters.allowance_day_of_week ? [{ ...account }] : [];
          resolve({ data: rows, error: null });
        },
      };
      return chain;
    },
    async rpc(_fn: string, args: Record<string, unknown>) {
      if (args.p_expected_last !== account.last_allowance_at) return { data: { ok: false }, error: null };
      account.last_allowance_at = now.toISOString();
      paid.push(day(now));
      paidAt.push(now.getTime());
      return { data: { ok: true }, error: null };
    },
  };
  return {
    client,
    paid,
    paidAt,
    at(t: Date) { now = t; },
  };
}

/**
 * Runs the cron at five past every hour from `from` to `to`, moving the pay
 * day to `moveTo` at noon on `moveOn`. Before each run, asks the prediction
 * for the next pay; returns the pays and, for each prediction made while the
 * day did not move before the pay it predicted, the pair to compare.
 */
async function simulate(opts: {
  interval: number;
  payDay: number;
  lastPaid: string;
  moveOn: string;
  moveTo: number;
  to: string;
}) {
  const account: Account = {
    id: "acct",
    family_id: "fam",
    weekly_allowance_cents: 500,
    allowance_interval_days: opts.interval,
    allowance_day_of_week: opts.payDay,
    last_allowance_at: opts.lastPaid,
  };
  const b = bank(account);
  b.paid.push(day(opts.lastPaid));
  const predictions: { at: string; predicted: string; configChangesBefore: number }[] = [];
  const moveAt = Date.parse(`${opts.moveOn}T12:00:00Z`);
  const start = Date.parse(opts.lastPaid) + HOUR;
  const end = Date.parse(`${opts.to}T23:59:59Z`);
  for (let t = Math.floor(start / HOUR) * HOUR + 5 * 60 * 1000; t <= end; t += HOUR) {
    if (t >= moveAt && account.allowance_day_of_week !== opts.moveTo) account.allowance_day_of_week = opts.moveTo;
    const now = new Date(t);
    const predicted = nextAllowanceDate({
      lastAllowanceAt: account.last_allowance_at,
      intervalDays: account.allowance_interval_days,
      dayOfWeek: account.allowance_day_of_week,
      now,
    });
    predictions.push({ at: now.toISOString(), predicted: predicted ? day(predicted) : "none", configChangesBefore: t < moveAt ? moveAt : Infinity });
    b.at(now);
    expect(await processAllowance(b.client, now)).not.toHaveProperty("error");
  }
  // Each prediction against the first pay on or after its own day.
  const checks = predictions
    .map((p) => {
      // The run at the prediction's own hour comes after it.
      const at = b.paidAt.find((ms) => ms >= Date.parse(p.at));
      const actual = at === undefined ? "none" : day(new Date(at));
      return { ...p, actual };
    })
    // A prediction made before the move is about the old day; only those
    // whose pay came before the move can be held to it.
    // Predictions past the end of the run have nothing to be checked against.
    .filter((p) => p.predicted <= opts.to)
    .filter((p) => p.configChangesBefore === Infinity || (p.actual !== "none" && Date.parse(`${p.actual}T23:59:59Z`) < p.configChangesBefore));
  return { paid: b.paid, checks };
}

const MON = 1, TUE = 2, THU = 4, FRI = 5;

const CASES = [
  {
    name: "fortnightly, Monday to Tuesday the day after a pay",
    run: { interval: 14, payDay: MON, lastPaid: "2026-11-30T00:05:00Z", moveOn: "2026-11-30", moveTo: TUE, to: "2027-02-28" },
    // Old rule: 2026-12-01, the next day.
    paid: ["2026-11-30", "2026-12-08", "2026-12-22", "2027-01-05", "2027-01-19", "2027-02-02", "2027-02-16"],
  },
  {
    name: "fortnightly, Monday to Friday one week into the fortnight",
    run: { interval: 14, payDay: MON, lastPaid: "2026-11-30T00:05:00Z", moveOn: "2026-12-07", moveTo: FRI, to: "2027-02-28" },
    // Friday 11 December is 11 days on: more than half, so paid there.
    paid: ["2026-11-30", "2026-12-11", "2026-12-25", "2027-01-08", "2027-01-22", "2027-02-05", "2027-02-19"],
  },
  {
    name: "weekly, Monday to Thursday: three days is too soon",
    run: { interval: 7, payDay: MON, lastPaid: "2026-11-30T00:05:00Z", moveOn: "2026-11-30", moveTo: THU, to: "2027-01-31" },
    // Old rule: 2026-12-03.
    paid: ["2026-11-30", "2026-12-10", "2026-12-17", "2026-12-24", "2026-12-31", "2027-01-07", "2027-01-14", "2027-01-21", "2027-01-28"],
  },
  {
    name: "weekly, Monday to Friday: four days is enough",
    run: { interval: 7, payDay: MON, lastPaid: "2026-11-30T00:05:00Z", moveOn: "2026-11-30", moveTo: FRI, to: "2027-01-31" },
    paid: ["2026-11-30", "2026-12-04", "2026-12-11", "2026-12-18", "2026-12-25", "2027-01-01", "2027-01-08", "2027-01-15", "2027-01-22", "2027-01-29"],
  },
  {
    name: "every four weeks, Monday to Tuesday the day after a pay",
    run: { interval: 28, payDay: MON, lastPaid: "2026-11-30T00:05:00Z", moveOn: "2026-11-30", moveTo: TUE, to: "2027-04-30" },
    // Old rule: 2026-12-01. Tuesday 15 December is 15 days on, over half of 28.
    paid: ["2026-11-30", "2026-12-15", "2027-01-12", "2027-02-09", "2027-03-09", "2027-04-06"],
  },
  {
    name: "every 30 days (a custom interval), Monday to Thursday",
    run: { interval: 30, payDay: MON, lastPaid: "2026-11-30T00:05:00Z", moveOn: "2026-11-30", moveTo: THU, to: "2027-04-30" },
    // 16 days for 30: Thursday 17 December, then every 30 days rounded up to a Thursday.
    paid: ["2026-11-30", "2026-12-17", "2027-01-21", "2027-02-25", "2027-04-01"],
  },
];

for (const c of CASES) {
  test(`allowance calendar: ${c.name}`, async () => {
    const { paid, checks } = await simulate(c.run);
    expect(paid).toEqual(c.paid);
    // Never twice within the moved-day wait, never twice within a period on one day.
    for (let i = 1; i < paid.length; i++) {
      const gap = (Date.parse(paid[i]) - Date.parse(paid[i - 1])) / DAY;
      expect(gap, `${paid[i - 1]} -> ${paid[i]}`).toBeGreaterThanOrEqual(movedDayWaitDays(c.run.interval));
    }
    // Every hour's prediction named the day the cron then paid.
    const wrong = checks.filter((p) => p.predicted !== p.actual);
    expect(wrong.slice(0, 5)).toEqual([]);
    expect(checks.length).toBeGreaterThan(24 * 30);
  });
}

test("the wait after a moved pay day is more than half the interval", () => {
  expect(movedDayWaitDays(7)).toBe(4);
  expect(movedDayWaitDays(14)).toBe(8);
  expect(movedDayWaitDays(28)).toBe(15);
  expect(movedDayWaitDays(30)).toBe(16);
  expect(movedDayWaitDays(31)).toBe(16);
});
