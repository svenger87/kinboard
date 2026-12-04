import { test, expect } from "@playwright/test";
import { reserveAnonymousLimit, reserveLimit } from "../src/lib/rate-limit";

/**
 * A slot taken before the work and given back afterwards (lib/rate-limit.ts,
 * Reservation): the check and the hit are one synchronous step, and a refund
 * only ever takes back its own hit, inside its own window.
 */

let clock = 1_000_000_000_000;
const realNow = Date.now;
test.beforeEach(() => {
  clock = 1_000_000_000_000 + Math.floor(Math.random() * 1e9);
  Date.now = () => clock;
});
test.afterEach(() => {
  Date.now = realNow;
});

const key = () => `test:reserve:${Math.random()}`;

test("the slot is taken at once: the eleventh reservation of ten is refused before any of them finishes", () => {
  const k = key();
  const taken = Array.from({ length: 11 }, () => reserveLimit(k, 10, 60_000));
  expect(taken.filter((r) => r.limited)).toHaveLength(1);
  expect(taken[10].limited).toBe(true);
});

test("a refund gives the slot back, once", () => {
  const k = key();
  const all = Array.from({ length: 10 }, () => reserveLimit(k, 10, 60_000));
  expect(reserveLimit(k, 10, 60_000).limited).toBe(true);
  all[0].refund();
  all[0].refund(); // twice is still one
  expect(reserveLimit(k, 10, 60_000).limited).toBe(false);
  expect(reserveLimit(k, 10, 60_000).limited).toBe(true);
});

test("a refused reservation refunds nothing", () => {
  const k = key();
  Array.from({ length: 10 }, () => reserveAnonymousLimit(k, 10, 60_000));
  const refused = reserveAnonymousLimit(k, 10, 60_000);
  expect(refused.limited).toBe(true);
  refused.refund();
  expect(reserveAnonymousLimit(k, 10, 60_000).limited).toBe(true);
});

test("a refund after the window rolled over does not touch the next window", () => {
  for (const reserve of [reserveLimit, reserveAnonymousLimit]) {
    const k = key();
    const old = reserve(k, 3, 60_000);
    clock += 61_000;
    const next = Array.from({ length: 3 }, () => reserve(k, 3, 60_000));
    expect(next.every((r) => !r.limited)).toBe(true);
    // The old slot aged out by itself; giving it back must not free one of these.
    old.refund();
    expect(reserve(k, 3, 60_000).limited).toBe(true);
    // Right at the edge of its window, too.
    const k2 = key();
    const first = reserve(k2, 2, 60_000);
    clock += 60_000;
    reserve(k2, 2, 60_000);
    reserve(k2, 2, 60_000);
    first.refund();
    expect(reserve(k2, 2, 60_000).limited).toBe(true);
  }
});
