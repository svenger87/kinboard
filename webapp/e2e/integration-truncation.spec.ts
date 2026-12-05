import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { takePage } from "../src/lib/integration-page";
import { LISTS, MAX_ITEMS, readListRows } from "../src/lib/integration-lists";
import { RANGE_LIMIT, eventsOverlappingPage, type SearchDb } from "../src/lib/integration-event-search";
import { notePatch, notePatchRefusal } from "../src/lib/note-patch";
import { createTiedenwerkMcpServer, registeredTools } from "../src/lib/mcp/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { codeOnly } from "./source-helpers";

/**
 * Integration API reads that were cut short without saying so (#707).
 *
 * GET /lists/{list} read 500 rows in no order, and ticked items are never
 * cleared on their own: past 500 rows a family lost open tasks from Home
 * Assistant and from list_tasks at random. Calendar ranges stopped at 500
 * and notes at 100 with nothing in the answer to say so. Drawn notes came
 * back as blank text, and a text edit of one answered ok while the board
 * showed nothing. An item id that is not a UUID was a 500, and deleting a
 * shopping item that does not exist answered ok.
 *
 * The reads are tested against a fake client that really applies the
 * filters, orders and limit it is given, so a missing order really does
 * hand back the wrong rows here.
 */

type Row = Record<string, unknown>;

function fakeTable(table: string, rows: Row[]) {
  const db = {
    from(name: string) {
      expect(name).toBe(table);
      const filters: Array<(row: Row) => boolean> = [];
      const orders: Array<{ column: string; ascending: boolean; nullsFirst: boolean }> = [];
      let limit = Infinity;
      const chain = {
        select(_columns?: string) { return chain; },
        eq(column: string, value: unknown) { filters.push((r) => r[column] === value); return chain; },
        is(column: string, value: null) { filters.push((r) => column in r && r[column] === value); return chain; },
        in(column: string, values: unknown[]) { filters.push((r) => values.includes(r[column])); return chain; },
        lt(column: string, value: string) { filters.push((r) => Date.parse(r[column] as string) < Date.parse(value)); return chain; },
        gt(column: string, value: string) { filters.push((r) => Date.parse(r[column] as string) > Date.parse(value)); return chain; },
        order(column: string, options: { ascending: boolean; nullsFirst?: boolean }) {
          orders.push({ column, ascending: options.ascending, nullsFirst: options.nullsFirst ?? !options.ascending });
          return chain;
        },
        limit(count: number) { limit = count; return chain; },
        then<T>(resolve: (value: { data: Row[]; error: null }) => T) {
          const compare = (a: Row, b: Row) => {
            for (const { column, ascending, nullsFirst } of orders) {
              const x = a[column] ?? null, y = b[column] ?? null;
              if (x === y) continue;
              if (x === null) return nullsFirst ? -1 : 1;
              if (y === null) return nullsFirst ? 1 : -1;
              const d = (x as string | number | boolean) < (y as string | number | boolean) ? -1 : 1;
              return ascending ? d : -d;
            }
            return 0;
          };
          const data = rows.filter((r) => filters.every((f) => f(r))).sort(compare).slice(0, limit);
          return Promise.resolve(resolve({ data, error: null }));
        },
      };
      return chain;
    },
  };
  return db;
}

const FAMILY = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const day = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 3_600_000).toISOString();

/** Scrambled the way a heap is after years of updates: no order to rely on. */
function scramble<T>(rows: T[]): T[] {
  return rows.map((row, i) => ({ row, k: (i * 7919) % 1009 })).sort((a, b) => a.k - b.k).map(({ row }) => row);
}

test.describe("takePage", () => {
  test("says has_more only when there were more rows than the cap", () => {
    expect(takePage([1, 2, 3], 3)).toEqual({ rows: [1, 2, 3], has_more: false });
    expect(takePage([1, 2, 3, 4], 3)).toEqual({ rows: [1, 2, 3], has_more: true });
    expect(takePage(null, 3)).toEqual({ rows: [], has_more: false });
  });
});

test.describe("GET /lists/{list} keeps open items when the list is long", () => {
  test("600 completed one-off tasks and 3 open ones: all 3 open come back, first, and has_more says the rest", async () => {
    const done = Array.from({ length: 600 }, (_, i) => ({
      id: id(i), family_id: FAMILY, title: `done ${i}`, completed: true, created_at: day(i), deleted_at: null,
    }));
    const open = [700, 701, 702].map((n, i) => ({
      id: id(n), family_id: FAMILY, title: `open ${i}`, completed: false, created_at: day(i), deleted_at: null,
    }));
    const binnedOpen = { id: id(800), family_id: FAMILY, title: "binned", completed: false, created_at: day(900), deleted_at: day(901) };
    const foreign = { id: id(900), family_id: OTHER, title: "theirs", completed: false, created_at: day(900), deleted_at: null };
    const db = fakeTable("todos", scramble([...done, ...open, binnedOpen, foreign]));

    const page = await readListRows(db.from(LISTS.tasks.table).select("id, title, completed").eq("family_id", FAMILY), LISTS.tasks);
    expect(page.rows).toHaveLength(MAX_ITEMS);
    expect(page.has_more).toBe(true);
    // Open first, newest first; then the most recent completed ones.
    expect(page.rows.slice(0, 3).map((r) => r.title)).toEqual(["open 2", "open 1", "open 0"]);
    expect(page.rows[3].title).toBe("done 599");
    expect(page.rows.at(-1)!.title).toBe(`done ${600 - (MAX_ITEMS - 3)}`);
    expect(page.rows.map((r) => r.title)).not.toContain("binned");
    expect(page.rows.map((r) => r.title)).not.toContain("theirs");
  });

  test("a short list comes back whole, with has_more false", async () => {
    const db = fakeTable("todos", [
      { id: id(1), family_id: FAMILY, title: "a", completed: true, created_at: day(2), deleted_at: null },
      { id: id(2), family_id: FAMILY, title: "b", completed: false, created_at: day(1), deleted_at: null },
    ]);
    const page = await readListRows(db.from(LISTS.tasks.table).select("id, title, completed").eq("family_id", FAMILY), LISTS.tasks);
    expect(page).toEqual({ rows: [expect.objectContaining({ title: "b" }), expect.objectContaining({ title: "a" })], has_more: false });
  });

  test("shopping: unticked items, a null `checked` among them, come before ticked ones", async () => {
    const ticked = Array.from({ length: 520 }, (_, i) => ({ id: id(i), family_id: FAMILY, name: `ticked ${i}`, checked: true, created_at: day(i + 100) }));
    const db = fakeTable("shopping_items", scramble([
      ...ticked,
      { id: id(600), family_id: FAMILY, name: "milk", checked: false, created_at: day(1) },
      { id: id(601), family_id: FAMILY, name: "bread", checked: null, created_at: day(2) },
    ]));
    const page = await readListRows(db.from(LISTS.shopping.table).select("id, name, checked").eq("family_id", FAMILY), LISTS.shopping);
    expect(page.has_more).toBe(true);
    expect(page.rows.slice(0, 2).map((r) => r.name).sort()).toEqual(["bread", "milk"]);
    // Shopping has no recycle bin: no deleted_at filter is sent (the fake
    // would drop every row if one were, as the real table would 400).
    expect(page.rows).toHaveLength(MAX_ITEMS);
  });

  test("the route answers with has_more, and still with list and items", () => {
    const src = codeOnly(readFileSync(join(__dirname, "../src/app/api/integration/v1/lists/[list]/route.ts"), "utf8"));
    expect(src).toContain("readListRows(");
    expect(src).toMatch(/\.from\(def\.table\)\s*\.select\(columns\)\s*\.eq\("family_id", context\.familyId\)/);
    expect(src).toMatch(/NextResponse\.json\(\{ list, items, has_more: page\.has_more \}\)/);
  });
});

test.describe("GET /calendar/events says when a range was cut", () => {
  const CAL = "f1563352-af89-41e6-9173-cf9f616fbeb2";
  const event = (n: number) => ({
    id: id(n), calendar_id: CAL, title: `e${n}`,
    start_at: day(n), end_at: day(n + 1), all_day: false,
  });
  const WINDOW = { start: new Date("2025-01-01T00:00:00Z"), end: new Date("2028-01-01T00:00:00Z") };

  test(`more than ${RANGE_LIMIT} events: the earliest ${RANGE_LIMIT} and has_more`, async () => {
    const db = fakeTable("events", scramble(Array.from({ length: RANGE_LIMIT + 20 }, (_, i) => event(i)))) as unknown as SearchDb;
    const page = await eventsOverlappingPage(db, [CAL], WINDOW.start, WINDOW.end, "Europe/Berlin");
    expect(page.events).toHaveLength(RANGE_LIMIT);
    expect(page.has_more).toBe(true);
    expect(page.events[0].id).toBe(id(0));
    expect(page.events.at(-1)!.id).toBe(id(RANGE_LIMIT - 1));
  });

  test(`exactly ${RANGE_LIMIT}: all of them, has_more false`, async () => {
    const db = fakeTable("events", Array.from({ length: RANGE_LIMIT }, (_, i) => event(i))) as unknown as SearchDb;
    const page = await eventsOverlappingPage(db, [CAL], WINDOW.start, WINDOW.end, "Europe/Berlin");
    expect(page).toMatchObject({ has_more: false });
    expect(page.events).toHaveLength(RANGE_LIMIT);
  });

  test("the route's range read answers with has_more", () => {
    const src = codeOnly(readFileSync(join(__dirname, "../src/app/api/integration/v1/calendar/events/route.ts"), "utf8"));
    expect(src).toContain("eventsOverlappingPage(");
    expect(src).toMatch(/events: page\.events, has_more: page\.has_more/);
  });
});

test.describe("notes: kind, has_more, and no text edit of a drawn note", () => {
  test("a content edit of a drawn note is refused; pinning it is not", () => {
    const content = notePatch({ content: "Buy milk" });
    const pinned = notePatch({ pinned: true });
    const both = notePatch({ content: "Buy milk", pinned: true });
    if (!content.ok || !pinned.ok || !both.ok) throw new Error("patches should parse");
    expect(notePatchRefusal("drawn", content.patch)).toMatch(/drawn/);
    expect(notePatchRefusal("drawn", both.patch)).toMatch(/drawn/);
    expect(notePatchRefusal("drawn", pinned.patch)).toBeNull();
    expect(notePatchRefusal("typed", content.patch)).toBeNull();
    // A row from before migration 108 read through an older select has no kind: typed.
    expect(notePatchRefusal(null, content.patch)).toBeNull();
  });

  test("the PATCH route answers 409 conflict with that refusal, after a 404 for a missing note", () => {
    const src = codeOnly(readFileSync(join(__dirname, "../src/app/api/integration/v1/notes/[id]/route.ts"), "utf8"));
    expect(src).toContain("notePatchRefusal(current.kind, result.patch)");
    expect(src).toMatch(/code: "conflict" \}, \{ status: 409 \}/);
  });

  test("the GET route selects kind and reads one more than it returns", () => {
    const src = codeOnly(readFileSync(join(__dirname, "../src/app/api/integration/v1/notes/route.ts"), "utf8"));
    expect(src).toMatch(/\.select\("id, content, kind, pinned/);
    expect(src).toContain(".limit(NOTES_LIMIT + 1)");
    expect(src).toMatch(/notes: page\.rows, has_more: page\.has_more/);
  });
});

test.describe("list items: ids that name nothing answer 404", () => {
  const src = () => codeOnly(readFileSync(join(__dirname, "../src/app/api/integration/v1/lists/[list]/[item]/route.ts"), "utf8"));

  test("PATCH and DELETE both refuse a non-UUID id before asking the database", () => {
    const code = src();
    const checks = code.match(/if \(!isUuid\(item\)\) \{\s*return NextResponse\.json\(\{ error: "no such item", code: "not_found" \}, \{ status: 404 \}\);/g) ?? [];
    expect(checks).toHaveLength(2);
    // Before the first database call in each handler.
    for (const handler of code.split(/export async function /).slice(1)) {
      expect(handler.indexOf("isUuid(item)"), handler.slice(0, 6)).toBeGreaterThan(-1);
      expect(handler.indexOf("isUuid(item)")).toBeLessThan(handler.indexOf(".from("));
    }
  });

  test("a shopping DELETE reads back what it removed and answers 404 when that was nothing", () => {
    const code = src();
    // The last delete in the file is the shopping one (tasks are soft-deleted above it).
    const shopping = code.slice(code.lastIndexOf(".delete()"));
    expect(shopping).toMatch(/^\.delete\(\)[\s\S]*?\.select\("id"\);/);
    expect(shopping).toMatch(/if \(!data \|\| data\.length === 0\) \{\s*return NextResponse\.json\(\{ error: "no such item", code: "not_found" \}, \{ status: 404 \}\);/);
  });
});

test.describe("the assistant tools say where they stop", () => {
  const server = createTiedenwerkMcpServer(
    { token: "kbi_test", clientId: "test-client", scopes: ["family:read", "notes:read", "notes:write"] } as AuthInfo,
    "https://kb.example.com",
    async () => ({ ok: true }),
  );
  const description = (name: string) => (registeredTools(server)[name] as unknown as { description: string }).description;

  test("list_tasks, list_shopping_items and list_calendar_events name their cap and has_more", () => {
    for (const name of ["list_tasks", "list_shopping_items"]) {
      expect(description(name), name).toContain(`At most ${MAX_ITEMS}`);
      expect(description(name), name).toContain("has_more");
    }
    expect(description("list_tasks")).toContain("open tasks first");
    expect(description("list_calendar_events")).toContain(`At most ${RANGE_LIMIT} events`);
    expect(description("list_calendar_events")).toContain("has_more");
  });

  test("list_notes names its cap, has_more and kind; update_note says a drawn note has no text", () => {
    expect(description("list_notes")).toContain("100 newest");
    expect(description("list_notes")).toContain("has_more");
    expect(description("list_notes")).toContain("drawn");
    expect(description("update_note")).toContain("A drawn note");
  });
});
