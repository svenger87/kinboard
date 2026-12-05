import { test, expect } from "@playwright/test";
import { SERVICES, runReservedService } from "../src/app/api/integration/v1/services/[service]/route";
import { IN_PROGRESS, type IdempotencyStore, type StoredResult } from "../src/lib/integration-idempotency";

/**
 * services/add_pocket_money reserves its Idempotency-Key before it books
 * (runReservedService, withIdempotency). Once the booking has been sent its
 * outcome may be unknown — the database may have booked and the answer got
 * lost — so from then on a failure keeps the key: a retry with it is
 * answered, never booked again. A refusal decided before anything was sent
 * gives the key back, so a corrected retry with it books.
 */

const FAMILY = "11111111-1111-4111-8111-111111111111";
const KID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ACCOUNT = "acct-kid";

/** The idempotency table, in memory: one row per key, as the primary key allows. */
function memoryStore() {
  const rows = new Map<string, StoredResult>();
  const store: IdempotencyStore = {
    async reserve({ key, requestHash }) {
      const taken = rows.get(key);
      if (taken) return { kind: "taken", stored: taken };
      rows.set(key, { status: IN_PROGRESS, response: { in_progress: true }, request_hash: requestHash });
      return { kind: "reserved" };
    },
    async complete({ key, status, response }) {
      const row = rows.get(key);
      if (!row || row.status !== IN_PROGRESS) throw new Error("The reservation was gone");
      rows.set(key, { ...row, status, response });
    },
    async release({ key }) {
      if (rows.get(key)?.status === IN_PROGRESS) rows.delete(key);
    },
  };
  return { store, rows };
}

type Rpc = "books" | "books-then-the-answer-is-lost" | "insufficient_funds" | "unreachable";

/** A family with one child and an account; `rpc` says how book_pocket_money behaves. */
function family(opts: { rpc?: Rpc; peopleFail?: boolean } = {}) {
  const bookings: number[] = [];
  let balance = 1000;
  const db = {
    from(table: string) {
      const chain: Record<string, unknown> = {};
      for (const m of ["select", "eq", "is"]) chain[m] = () => chain;
      chain.maybeSingle = async () => {
        if (table === "people") {
          return opts.peopleFail ? { data: null, error: { message: "down" } } : { data: { id: KID, name: "Kid", is_child: true }, error: null };
        }
        return { data: { id: ACCOUNT, currency: "EUR", balance_cents: balance }, error: null };
      };
      // A lookup by name reads the list.
      chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve(
        table === "people" && opts.peopleFail
          ? { data: null, error: { message: "down" } }
          : { data: [{ id: KID, name: "Kid" }], error: null },
      ).then(resolve);
      return chain;
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      if (fn !== "book_pocket_money") throw new Error(fn);
      const mode = opts.rpc ?? "books";
      if (mode === "unreachable") return { data: null, error: { message: "fetch failed" } };
      if (mode === "insufficient_funds") return { data: { ok: false, error: "insufficient_funds" }, error: null };
      bookings.push(args.p_amount_cents as number);
      balance += args.p_amount_cents as number;
      // Booked and committed; the answer never arrives.
      if (mode === "books-then-the-answer-is-lost") return { data: null, error: { message: "connection reset" } };
      return { data: { ok: true, transaction: { id: `t${bookings.length}` }, balance_cents: balance }, error: null };
    },
  };
  return { db, bookings, setRpc: (m: Rpc) => { opts.rpc = m; } };
}

function call(db: unknown, store: IdempotencyStore, body: Record<string, unknown>, key = "retry-key-1") {
  return runReservedService(SERVICES.add_pocket_money, {
    familyId: FAMILY, key, service: "add_pocket_money", requestHash: JSON.stringify(body), body, assistant: false, db,
  }, store);
}

/** What the route answers: a throw is its 500. */
async function status(p: Promise<{ status: number }>): Promise<number> {
  try {
    return (await p).status;
  } catch {
    return 500;
  }
}

test("booked, but the answer was lost: a 500, and a retry with the same key books nothing more", async () => {
  const f = family({ rpc: "books-then-the-answer-is-lost" });
  const { store, rows } = memoryStore();
  const body = { person_id: KID, amount: 2 };
  expect(await status(call(f.db, store, body))).toBe(500);
  expect(f.bookings).toEqual([200]);
  // The key is still taken.
  expect(rows.get("retry-key-1")).toBeDefined();
  // The database answers again, and the caller retries: not booked a second time.
  f.setRpc("books");
  const retry = await call(f.db, store, body);
  expect(retry.status).toBe(409);
  expect(retry.body).toMatchObject({ code: "conflict", reason: "in_progress" });
  expect(f.bookings).toEqual([200]);
  // And the next retry gets the same answer: stable, not a booking.
  expect((await call(f.db, store, body)).status).toBe(409);
  expect(f.bookings).toEqual([200]);
});

test("the database could not be reached for the booking: the outcome is not known either, the key stays", async () => {
  const f = family({ rpc: "unreachable" });
  const { store } = memoryStore();
  const body = { person_id: KID, amount: 2 };
  expect(await status(call(f.db, store, body))).toBe(500);
  f.setRpc("books");
  expect((await call(f.db, store, body)).status).toBe(409);
  expect(f.bookings).toEqual([]);
});

test("failing before the booking was sent gives the key back: the retry books, once", async () => {
  const f = family({ peopleFail: true });
  const { store, rows } = memoryStore();
  const body = { person: "Kid", amount: 2 };
  expect(await status(call(f.db, store, body))).toBe(500);
  expect(rows.size).toBe(0);
  const healthy = family();
  const retry = await call(healthy.db, store, body);
  expect(retry.status).toBe(201);
  expect(healthy.bookings).toEqual([200]);
  // Its success is remembered: one more retry replays it.
  const again = await call(healthy.db, store, body);
  expect(again.status).toBe(201);
  expect(again.headers).toMatchObject({ "idempotent-replay": "true" });
  expect(healthy.bookings).toEqual([200]);
});

test("a refusal decided before anything was booked gives the key back", async () => {
  const { store, rows } = memoryStore();
  // Not an exact amount: refused before anything is read.
  const f = family();
  expect((await call(f.db, store, { person_id: KID, amount: 1.005 }, "k-amount")).status).toBe(400);
  // Not enough money: the database said so, and booked nothing.
  const poor = family({ rpc: "insufficient_funds" });
  expect((await call(poor.db, store, { person_id: KID, amount: -50 }, "k-funds")).status).toBe(400);
  expect(rows.size).toBe(0);
  // The corrected retry with the same key books.
  expect((await call(f.db, store, { person_id: KID, amount: 1.01 }, "k-amount")).status).toBe(201);
  expect(f.bookings).toEqual([101]);
});
