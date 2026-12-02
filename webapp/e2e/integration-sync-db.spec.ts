import { test, expect } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { SKIP_WITHOUT_DATABASE, dbContainer } from "./whole-database";

/**
 * The full-state syncs' rules against the running database
 * (migrations/107_integration_sync.sql): ledger_sync_apply(),
 * shopping_sync_apply() and the reversal, called the way the routes call
 * them. Each test runs in BEGIN … ROLLBACK in families of its own, except
 * the concurrency one, which needs two committed sessions and cleans up.
 */

test.skip(SKIP_WITHOUT_DATABASE, "no database container reachable, and no FAMILY_CODE promising a stack");
// One set of fixed ids, and one test commits them: never two at once.
test.describe.configure({ mode: "serial" });

const psqlArgs = () => ["exec", "-i", dbContainer(), "psql", "-U", "postgres", "-d", "postgres", "-tA", "-q", "-v", "ON_ERROR_STOP=1"];

function rolledBack(sql: string): string[] {
  return execFileSync("docker", psqlArgs(), {
    input: `BEGIN;\n${SEED}\n${sql}\nROLLBACK;\n`, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  }).trim().split("\n").filter((l) => l.length > 0);
}

function committed(sql: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", psqlArgs(), { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err || `psql exited ${code}`))));
    child.stdin.end(sql);
  });
}

const FAM = "0f0f0f0f-0000-4000-8000-00000000a107";
const OTHER = "0f0f0f0f-0000-4000-8000-00000000a108";
const KID = "0f0f0f0f-0000-4000-8000-00000000b107";
const OTHER_KID = "0f0f0f0f-0000-4000-8000-00000000b108";
const ACCT = "0f0f0f0f-0000-4000-8000-00000000c107";
const OTHER_ACCT = "0f0f0f0f-0000-4000-8000-00000000c108";
const TZ = "Europe/Berlin";

const SEED = `
INSERT INTO families (id, name, join_code) VALUES
  ('${FAM}', 'claude-sync-db', 'CLSY' || upper(substr(md5(random()::text), 1, 6))),
  ('${OTHER}', 'claude-sync-db-other', 'CLSY' || upper(substr(md5(random()::text), 1, 6)));
INSERT INTO people (id, family_id, name, is_child) VALUES ('${KID}', '${FAM}', 'claude-kid', true), ('${OTHER_KID}', '${OTHER}', 'claude-other', true);
INSERT INTO pocket_money_accounts (id, family_id, person_id) VALUES ('${ACCT}', '${FAM}', '${KID}'), ('${OTHER_ACCT}', '${OTHER}', '${OTHER_KID}');
`;

type Entry = { entry_id: number; amount_cents: number; note?: string | null; entry_date: string; auto?: boolean };
const entry = (id: number, cents: number, date = "2026-11-02", auto = false, note: string | null = null): Entry =>
  ({ entry_id: id, amount_cents: cents, note, entry_date: date, auto });
const accounts = (entries: Entry[], account = ACCT) => JSON.stringify([{ account_id: account, entries }]);
const sync = (entries: Entry[], opts: { dry?: boolean; allow?: boolean; account?: string; family?: string } = {}) =>
  `SELECT ledger_sync_apply('${opts.family ?? FAM}', '${TZ}', '${accounts(entries, opts.account)}'::jsonb, ${opts.dry ?? false}, ${opts.allow ?? false}, NULL, 'claude-token');`;
const book = (cents: number, type: string, note: string) =>
  `SELECT book_pocket_money('${FAM}', '${ACCT}', ${cents}, '${type}', '${note}') ->> 'ok';`;
const state = `SELECT 'state|' || balance_cents || '|' || lifetime_saved_cents || '|' ||
  (SELECT string_agg(type || ':' || amount_cents || ':' || coalesce(note, ''), ',' ORDER BY type, amount_cents, coalesce(note, '') COLLATE "C")
     FROM pocket_money_transactions WHERE account_id = '${ACCT}') FROM pocket_money_accounts WHERE id = '${ACCT}';`;
const json = (line: string) => JSON.parse(line) as Record<string, any>;
const states = (out: string[]) => out.filter((l) => l.startsWith("state|"));

test.describe("ledger_sync_apply", () => {
  test("rows the sync did not book are never touched: board bookings, allowance, interest stay", () => {
    const out = rolledBack(`
      ${book(1000, "manual_deposit", "board")}
      ${book(500, "allowance", "weekly")}
      ${book(12, "interest", "interest")}
      ${sync([entry(1, 300), entry(2, -100)])}
      ${sync([entry(1, 300)], { allow: true })}
      ${state}`);
    expect(json(out[3])).toMatchObject({ ok: true, inserted: 2, adopted: 0, deleted: 0 });
    expect(json(out[4])).toMatchObject({ ok: true, deleted: 1 });
    // 1000 + 500 + 12 + 300 left; the sync's withdrawal reversed.
    expect(states(out)).toEqual(["state|1812|1812|allowance:500:weekly,interest:12:interest,manual_deposit:300:,manual_deposit:1000:board"]);
  });

  test("an account sent with no entries is refused, and so is removing too many; with the flag both go through", () => {
    const five = [1, 2, 3, 4, 5, 6].map((i) => entry(i, 100 * i));
    const out = rolledBack(`
      ${book(50, "manual_deposit", "board")}
      ${sync(five)}
      ${sync([])}
      ${sync([entry(1, 100), entry(2, 200), entry(3, 300), entry(4, 400)])}
      ${sync([entry(1, 100)], { dry: true })}
      ${state}
      ${sync([], { allow: true })}
      ${state}`);
    expect(json(out[2])).toMatchObject({ ok: false, error: "mass_delete", accounts: [{ reason: "no_entries", removing: 6, owned: 6 }] });
    expect(json(out[3])).toMatchObject({ ok: false, error: "mass_delete", accounts: [{ reason: "too_many_removals", removing: 2, owned: 6 }] });
    expect(json(out[4])).toMatchObject({ ok: false, error: "mass_delete", dry_run: true });
    expect(states(out)[0]).toBe("state|2150|2150|manual_deposit:50:board,manual_deposit:100:,manual_deposit:200:,manual_deposit:300:,manual_deposit:400:,manual_deposit:500:,manual_deposit:600:");
    // Confirmed: the sync's six go, the board's 50 stays.
    expect(states(out)[1]).toBe("state|50|50|manual_deposit:50:board");
  });

  test("removing one of several is allowed without the flag", () => {
    const out = rolledBack(`
      ${sync([entry(1, 100), entry(2, 200), entry(3, 300), entry(4, 400), entry(5, 500)])}
      ${sync([entry(1, 100), entry(2, 200), entry(3, 300), entry(4, 400)])}`);
    expect(json(out[1])).toMatchObject({ ok: true, deleted: 1 });
  });

  test("dry_run writes nothing and reports exactly what the real push does", () => {
    const out = rolledBack(`
      ${book(1000, "manual_deposit", "board")}
      ${sync([entry(1, 300), entry(2, -200), entry(3, 700, "2026-11-03", true)], { dry: true })}
      ${state}
      SELECT 'runs|' || count(*) FROM integration_sync_runs WHERE family_id = '${FAM}';
      SELECT 'mirror|' || count(*) FROM ledger_sync_mirror WHERE family_id = '${FAM}';
      ${sync([entry(1, 300), entry(2, -200), entry(3, 700, "2026-11-03", true)])}
      SELECT 'runs|' || count(*) || '|' || max(token_name) FROM integration_sync_runs WHERE family_id = '${FAM}';`);
    const dry = json(out[1]);
    const real = json(out[5]);
    expect(dry).toMatchObject({ ok: true, dry_run: true, inserted: 3 });
    expect(out[2]).toBe("state|1000|1000|manual_deposit:1000:board");
    expect(out[3]).toBe("runs|0");
    expect(out[4]).toBe("mirror|0");
    expect({ ...dry, dry_run: false }).toEqual(real);
    expect(out[6]).toBe("runs|1|claude-token");
  });

  test("a repeat push changes nothing and records nothing", () => {
    const push = [entry(1, 300), entry(2, -200)];
    const out = rolledBack(`
      ${sync(push)}
      ${sync(push)}
      SELECT 'runs|' || count(*) FROM integration_sync_runs WHERE family_id = '${FAM}';`);
    expect(json(out[1])).toMatchObject({ ok: true, inserted: 0, updated: 0, deleted: 0, adopted: 0, unchanged: 2 });
    expect(out[2]).toBe("runs|1");
  });

  test("adoption is strict: same amount on another day, or another type, is not taken over", () => {
    const out = rolledBack(`
      SELECT book_pocket_money_dated('${FAM}', '${ACCT}', 300, 'manual_deposit', 'old same day', ('2026-11-02'::date + time '12:00') AT TIME ZONE '${TZ}') ->> 'ok';
      SELECT book_pocket_money_dated('${FAM}', '${ACCT}', 400, 'manual_deposit', 'old other day', ('2026-11-01'::date + time '12:00') AT TIME ZONE '${TZ}') ->> 'ok';
      SELECT book_pocket_money_dated('${FAM}', '${ACCT}', 500, 'adjustment', 'old other type', ('2026-11-02'::date + time '12:00') AT TIME ZONE '${TZ}') ->> 'ok';
      ${sync([entry(1, 300, "2026-11-02", false, "ledger note"), entry(2, 400), entry(3, 500)])}
      ${state}
      ${sync([entry(1, 300, "2026-11-02", false, "new note")], { allow: true })}
      ${state}`);
    expect(json(out[3])).toMatchObject({ ok: true, adopted: 1, inserted: 2 });
    // The adopted row kept its own note: adoption rewrites nothing.
    expect(out[4]).toBe("state|2100|1600|adjustment:500:old other type,manual_deposit:300:old same day,manual_deposit:400:,manual_deposit:400:old other day,manual_deposit:500:");
    // A note edit follows on the adopted row; the sync's own two are reversed; the rows it never owned stay.
    expect(out[6]).toBe("state|1200|700|adjustment:500:old other type,manual_deposit:300:new note,manual_deposit:400:old other day");
  });

  test("rows a parent could not book by hand are never adopted, and an adopted row is never reversed", () => {
    const today = `(now() AT TIME ZONE '${TZ}')::date`;
    const todayEntries = (ids: [number, number, boolean][]) =>
      `jsonb_build_array(jsonb_build_object('account_id', '${ACCT}', 'entries', jsonb_build_array(${ids
        .map(([id, cents, auto]) => `jsonb_build_object('entry_id', ${id}, 'amount_cents', ${cents}, 'note', null, 'entry_date', ${today}, 'auto', ${auto})`)
        .join(", ")})))`;
    const push = (ids: [number, number, boolean][], allow = false) =>
      `SELECT ledger_sync_apply('${FAM}', '${TZ}', ${ids.length ? todayEntries(ids) : `jsonb_build_array(jsonb_build_object('account_id', '${ACCT}', 'entries', '[]'::jsonb))`}, false, ${allow});`;
    const out = rolledBack(`
      ${book(5000, "manual_deposit", "hand")}
      ${book(500, "allowance", "weekly")}
      INSERT INTO pocket_money_goals (id, account_id, name, target_amount_cents) VALUES ('0f0f0f0f-0000-4000-8000-00000000d107', '${ACCT}', 'Bike', 1000);
      SELECT book_pocket_money('${FAM}', '${ACCT}', -300, 'withdrawal', 'for the bike', '0f0f0f0f-0000-4000-8000-00000000d107') ->> 'ok';
      INSERT INTO pocket_money_withdrawal_requests (account_id, amount_cents, reason) VALUES ('${ACCT}', 200, 'Kino');
      SELECT decide_pocket_money_withdrawal('${FAM}', (SELECT id FROM pocket_money_withdrawal_requests WHERE account_id = '${ACCT}'), 'approved') ->> 'ok';
      ${book(-150, "withdrawal", "by hand")}
      ${push([[1, 500, true], [2, -300, false], [3, -200, false], [4, -150, false]])}
      ${state}
      ${push([], true)}
      ${state}`);
    // Allowance, the goal's withdrawal and the approved request are booked
    // anew, not taken over; only the hand withdrawal is adopted.
    expect(json(out[5])).toMatchObject({ ok: true, adopted: 1, inserted: 3 });
    // Emptying the ledger reverses the three it booked and only unpairs the
    // adopted one: every row that was there before stays.
    expect(json(out[7])).toMatchObject({ ok: true, deleted: 3, released: 1 });
    expect(out[8]).toBe("state|4850|5500|allowance:500:weekly,manual_deposit:5000:hand,withdrawal:-300:for the bike,withdrawal:-200:Kino,withdrawal:-150:by hand");
  });

  test("an adopted entry's amount is not changed by a push: refused, nothing changed", () => {
    const out = rolledBack(`
      SELECT book_pocket_money_dated('${FAM}', '${ACCT}', 300, 'manual_deposit', 'old', ('2026-11-02'::date + time '12:00') AT TIME ZONE '${TZ}') ->> 'ok';
      ${sync([entry(1, 300)])}
      ${sync([entry(1, 350)])}
      ${state}`);
    expect(json(out[1])).toMatchObject({ ok: true, adopted: 1 });
    expect(json(out[2])).toMatchObject({ ok: false, error: "adopted_amount", account_id: ACCT, entry_id: 1 });
    expect(out[3]).toBe("state|300|300|manual_deposit:300:old");
  });

  test("two identical candidates for one entry: neither is adopted, and the entry is named as ambiguous", () => {
    const out = rolledBack(`
      ${book(300, "manual_deposit", "a")}
      ${book(300, "manual_deposit", "b")}
      SELECT 'x|' || (ledger_sync_apply('${FAM}', '${TZ}', jsonb_build_array(jsonb_build_object('account_id', '${ACCT}', 'entries',
        jsonb_build_array(jsonb_build_object('entry_id', 7, 'amount_cents', 300, 'note', null, 'entry_date', (now() AT TIME ZONE '${TZ}')::date, 'auto', false)))),
        true) - 'accounts')::text;`);
    const answer = json(out[2].slice(2));
    expect(answer).toMatchObject({ adopted: 0, inserted: 1, ambiguous: [{ account_id: ACCT, entry_ids: [7] }] });
  });

  test("the balance never goes below zero: a push that would is refused whole", () => {
    const out = rolledBack(`
      ${sync([entry(1, 1000)])}
      ${book(-900, "withdrawal", "spent on the board")}
      ${sync([entry(2, 50), entry(3, 60)], { allow: true })}
      ${state}`);
    expect(json(out[2])).toMatchObject({ ok: false, error: "insufficient_funds", account_id: ACCT });
    expect(out[3]).toBe("state|100|1000|manual_deposit:1000:,withdrawal:-900:spent on the board");
  });

  test("another family's account is refused, and nothing is written for either family", () => {
    const out = rolledBack(`
      SELECT ledger_sync_apply('${FAM}', '${TZ}', '${JSON.stringify([
        { account_id: ACCT, entries: [entry(1, 100)] }, { account_id: OTHER_ACCT, entries: [entry(1, 100)] },
      ])}'::jsonb);
      SELECT 'tx|' || count(*) FROM pocket_money_transactions WHERE account_id IN ('${ACCT}', '${OTHER_ACCT}');`);
    expect(json(out[0])).toMatchObject({ ok: false, error: "unknown_account", account_id: OTHER_ACCT });
    expect(out[1]).toBe("tx|0");
  });

  test("an entry is dated noon of its day in the family's zone", () => {
    const out = rolledBack(`
      ${sync([entry(1, 100, "2026-07-01")])}
      SELECT 'at|' || to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') FROM pocket_money_transactions WHERE account_id = '${ACCT}';`);
    expect(out[1]).toBe("at|2026-07-01 10:00");
  });
});

test("a push and the allowance cron at once: both bookings land (no lost update)", async () => {
  // hard_delete, as delete_family() sets it: people carry the soft-delete trigger.
  const cleanup = `BEGIN; SELECT set_config('kinboard.hard_delete', 'on', true);
    DELETE FROM people WHERE id IN ('${KID}', '${OTHER_KID}');
    DELETE FROM families WHERE id IN ('${FAM}', '${OTHER}'); COMMIT;`;
  await committed(cleanup + SEED);
  try {
    await committed(`SELECT ledger_sync_apply('${FAM}', '${TZ}', '${accounts([entry(1, 1000)])}'::jsonb);`);
    // The push holds the account while it works; the cron's booking waits
    // for it and then moves the balance from what the push left.
    const push = committed(`BEGIN;
      SELECT ledger_sync_apply('${FAM}', '${TZ}', '${accounts([entry(1, 1000), entry(2, 250)])}'::jsonb);
      SELECT pg_sleep(1.5);
      COMMIT;`);
    await new Promise((r) => setTimeout(r, 400));
    const cron = committed(`SELECT pay_pocket_money_allowance('${ACCT}', 700, 'Weekly allowance', NULL) ->> 'ok';`);
    const [, paid] = await Promise.all([push, cron]);
    expect(paid).toBe("true");
    const final = await committed(`SELECT balance_cents || '|' || (SELECT sum(amount_cents) FROM pocket_money_transactions WHERE account_id = '${ACCT}')
      FROM pocket_money_accounts WHERE id = '${ACCT}';`);
    expect(final).toBe("1950|1950");
  } finally {
    await committed(cleanup);
  }
});

test.describe("reverse_pocket_money_transaction (manual_only)", () => {
  const reverse = (where: string) =>
    `SELECT reverse_pocket_money_transaction('${FAM}', (SELECT id FROM pocket_money_transactions WHERE account_id = '${ACCT}' AND ${where}), true);`;

  test("a hand booking is reversed; interest, allowance, adjustments and ledger rows are not", () => {
    const out = rolledBack(`
      ${book(1000, "manual_deposit", "hand")}
      ${book(500, "allowance", "weekly")}
      ${book(12, "interest", "interest")}
      ${book(30, "adjustment", "fix")}
      ${sync([entry(1, 200)])}
      ${reverse("type = 'allowance'")}
      ${reverse("type = 'interest'")}
      ${reverse("type = 'adjustment'")}
      ${reverse("note IS NULL AND amount_cents = 200")}
      ${reverse("note = 'hand'")}
      ${state}`);
    expect(json(out[5])).toMatchObject({ ok: false, error: "not_reversible" });
    expect(json(out[6])).toMatchObject({ ok: false, error: "not_reversible" });
    expect(json(out[7])).toMatchObject({ ok: false, error: "not_reversible" });
    expect(json(out[8])).toMatchObject({ ok: false, error: "ledger_sync" });
    expect(json(out[9])).toMatchObject({ ok: true, balance_cents: 742 });
    expect(out[10]).toBe("state|742|712|adjustment:30:fix,allowance:500:weekly,interest:12:interest,manual_deposit:200:");
  });

  test("an approved withdrawal request's booking is a redemption, not a hand booking", () => {
    const out = rolledBack(`
      ${book(1000, "manual_deposit", "hand")}
      INSERT INTO pocket_money_withdrawal_requests (account_id, amount_cents, reason) VALUES ('${ACCT}', 300, 'Kino');
      SELECT decide_pocket_money_withdrawal('${FAM}', (SELECT id FROM pocket_money_withdrawal_requests WHERE account_id = '${ACCT}'), 'approved') ->> 'ok';
      ${reverse("type = 'withdrawal'")}
      ${book(-100, "withdrawal", "hand out")}
      ${reverse("note = 'hand out'")}`);
    expect(json(out[2])).toMatchObject({ ok: false, error: "not_reversible" });
    expect(json(out[4])).toMatchObject({ ok: true, balance_cents: 700 });
  });

  test("never below zero, and never across families", () => {
    const out = rolledBack(`
      ${book(1000, "manual_deposit", "hand")}
      ${book(-800, "withdrawal", "spent")}
      ${reverse("note = 'hand'")}
      SELECT reverse_pocket_money_transaction('${OTHER}', (SELECT id FROM pocket_money_transactions WHERE note = 'spent'), true);
      ${state}`);
    expect(json(out[2])).toMatchObject({ ok: false, error: "insufficient_funds" });
    expect(json(out[3])).toMatchObject({ ok: false, error: "not_found" });
    expect(out[4]).toBe("state|200|1000|manual_deposit:1000:hand,withdrawal:-800:spent");
  });
});

test.describe("shopping_sync_apply", () => {
  const items = (list: [string, string, boolean][]) =>
    `'${JSON.stringify(list.map(([id, name, checked]) => ({ external_id: id, name, checked })))}'::jsonb`;
  const shop = (list: [string, string, boolean][], opts: { dry?: boolean; allow?: boolean; adopt?: boolean; source?: string; family?: string } = {}) =>
    `SELECT shopping_sync_apply('${opts.family ?? FAM}', '${opts.source ?? "app"}', ${items(list)}, ${opts.dry ?? false}, ${opts.allow ?? false}, ${opts.adopt ?? false}, NULL, 'claude-token');`;
  const board = (family = FAM) => `SELECT 'board|' || coalesce(string_agg(name || ':' || checked, ',' ORDER BY name COLLATE "C"), '') FROM shopping_items WHERE family_id = '${family}';`;
  const addOnBoard = (name: string, bring: string | null = null, family = FAM) =>
    `INSERT INTO shopping_items (family_id, name, bring_item_id) VALUES ('${family}', '${name}', ${bring ? `'${bring}'` : "NULL"});`;

  test("only its own items: board and Bring! items are never renamed, ticked or removed", () => {
    const out = rolledBack(`
      ${addOnBoard("Board bread")}
      ${addOnBoard("Bring milk", "bring-1")}
      ${addOnBoard("Board foreign", null, OTHER)}
      ${shop([["1", "Apples", false], ["2", "Eggs", false]])}
      ${shop([["1", "Green apples", true]])}
      ${board()}
      ${board(OTHER)}`);
    expect(json(out[0])).toMatchObject({ ok: true, inserted: 2, deleted: 0 });
    expect(json(out[1])).toMatchObject({ ok: true, updated: 1, deleted: 1 });
    expect(out[2]).toBe("board|Board bread:false,Bring milk:false,Green apples:true");
    expect(out[3]).toBe("board|Board foreign:false");
  });

  test("an empty push removes only its own items, and a whole list of more than five needs the flag", () => {
    const six: [string, string, boolean][] = [1, 2, 3, 4, 5, 6].map((i) => [String(i), `Item ${i}`, false]);
    const out = rolledBack(`
      ${addOnBoard("Board bread")}
      ${shop(six)}
      ${shop([])}
      ${board()}
      ${shop([], { dry: true, allow: true })}
      ${board()}
      ${shop([], { allow: true })}
      ${board()}`);
    expect(json(out[1])).toMatchObject({ ok: false, error: "mass_delete", removing: 6, owned: 6 });
    expect(out[2]).toBe("board|Board bread:false,Item 1:false,Item 2:false,Item 3:false,Item 4:false,Item 5:false,Item 6:false");
    expect(json(out[3])).toMatchObject({ ok: true, dry_run: true, deleted: 6 });
    expect(out[4]).toBe(out[2]);
    expect(json(out[5])).toMatchObject({ ok: true, deleted: 6, owned: 0 });
    expect(out[6]).toBe("board|Board bread:false");
  });

  test("a tick made on the board stays until the outside app changes that item", () => {
    const out = rolledBack(`
      ${shop([["1", "Apples", false]])}
      UPDATE shopping_items SET checked = true WHERE family_id = '${FAM}' AND name = 'Apples';
      ${shop([["1", "Apples", false]])}
      ${board()}
      ${shop([["1", "Apples", true]])}
      ${shop([["1", "Apples", false]])}
      ${board()}`);
    expect(json(out[1])).toMatchObject({ unchanged: 1, updated: 0 });
    expect(out[2]).toBe("board|Apples:true");
    expect(out[5]).toBe("board|Apples:false");
  });

  test("adoption only when asked, only one unowned same-named row without a Bring! link", () => {
    const out = rolledBack(`
      ${addOnBoard("Milk")}
      ${addOnBoard("Bread", "bring-2")}
      ${addOnBoard("Tea")}
      ${addOnBoard("tea ")}
      ${shop([["m", "milk", true], ["b", "Bread", false], ["t", "Tea", false]], { adopt: true })}
      ${board()}`);
    expect(json(out[0])).toMatchObject({ ok: true, adopted: 1, inserted: 2 });
    expect(out[1]).toBe("board|Bread:false,Bread:false,Milk:true,Tea:false,Tea:false,tea :false");
  });

  test("sources are kept apart: one app's push never removes another's items", () => {
    const out = rolledBack(`
      ${shop([["1", "From A", false]], { source: "app-a" })}
      ${shop([["1", "From B", false]], { source: "app-b" })}
      ${shop([], { source: "app-a", allow: true })}
      ${board()}`);
    expect(out[3]).toBe("board|From B:false");
  });
});
