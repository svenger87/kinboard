import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, partialMatchKey } from "@tanstack/react-query";
import { catalogQueryKeys } from "../src/hooks/use-item-catalog";
import { codeOnly } from "./source-helpers";

/**
 * An invalidation reaches a query only when its key is a prefix of the
 * query's key. Two did not: the catalogue's "everything for this family" key
 * had the family third in the search key and second in the prefix, and the
 * offline queue refreshed `["shopping-items"]`, a key no query has. Neither is
 * an error anywhere; the autocomplete just stayed stale for its five minutes,
 * and the list after an offline sync waited for the next change to come in.
 */

const FAMILY = "aaaaaaaa-0000-0000-0000-000000000000";
const read = (...p: string[]) => codeOnly(readFileSync(join(__dirname, "..", ...p), "utf8"));

test("the catalogue's family key reaches the autocomplete and barcode queries", async () => {
  // The search query appends the Bring! categories flag (use-item-catalog.ts).
  const search = [...catalogQueryKeys.search(FAMILY, "milk"), true];
  const barcode = catalogQueryKeys.barcode(FAMILY, "4006381333931");
  expect(partialMatchKey(search, catalogQueryKeys.all(FAMILY))).toBe(true);
  expect(partialMatchKey(barcode, catalogQueryKeys.all(FAMILY))).toBe(true);
  // Another family's prefix does not.
  expect(partialMatchKey(search, catalogQueryKeys.all("bbbbbbbb-0000-0000-0000-000000000000"))).toBe(false);

  // And through a real cache, the way useSaveToCatalog and the change feed call it.
  const client = new QueryClient();
  client.setQueryData(search, [{ name: "Milk" }]);
  await client.invalidateQueries({ queryKey: catalogQueryKeys.all(FAMILY) });
  expect(client.getQueryState(search)?.isInvalidated).toBe(true);
  client.clear();
});

test("the change feed's catalogue case uses the family prefix", () => {
  const hook = read("src", "hooks", "use-realtime.ts");
  const m = /case "item_catalog":\s*batch\.invalidateQueries\(\{\s*queryKey:\s*\["item-catalog", family\.id\]/.exec(hook);
  expect(m).not.toBeNull();
});

test("an offline sync refreshes the shopping list's own key", () => {
  const queue = read("src", "hooks", "use-offline-queue.ts");
  expect(queue).not.toMatch(/\["shopping-items"\]/);
  expect(queue).toMatch(/invalidateQueries\(\{\s*queryKey:\s*queryKeys\.shoppingItems\(familyId\)\s*\}\)/);
  // The list reads that key (use-offline-shopping.ts).
  expect(read("src", "hooks", "use-offline-shopping.ts")).toMatch(/useOfflineCachedQuery<ShoppingItem\[\]>\(\s*queryKeys\.shoppingItems\(familyId\)/);
});

/**
 * Tickers, vehicles and media players are edited in Settings and shown by
 * widgets that do not poll, so another screen showed the old list until it
 * reloaded. Their rows now announce changes (migration 115); the handler has
 * to invalidate the keys their hooks actually use.
 */
test("the widget tables' cases reach their hooks' keys", () => {
  const hook = read("src", "hooks", "use-realtime.ts");
  const keyOf = (file: string, name: string) => {
    const m = new RegExp(`const ${name} = "([a-z-]+)"`).exec(read("src", "hooks", file));
    expect(m, `${name} in ${file}`).not.toBeNull();
    return m![1];
  };
  const cases: [string, string][] = [
    ["tickers", keyOf("use-tickers.ts", "TICKERS_KEY")],
    ["vehicles", keyOf("use-vehicles.ts", "VEHICLES_KEY")],
    ["media_players", keyOf("use-media-players.ts", "KEY")],
  ];
  for (const [table, key] of cases) {
    const body = new RegExp(`case "${table}":\\s*batch\\.invalidateQueries\\(\\{\\s*queryKey:\\s*\\[([^\\]]*)\\]`).exec(hook);
    expect(body, `a case for ${table}`).not.toBeNull();
    const first = /"([a-z-]+)"/.exec(body![1]);
    expect(first?.[1], table).toBe(key);
  }
});

test("the stream resyncs on every open, the first one included", () => {
  const hook = read("src", "hooks", "use-realtime.ts");
  const open = /es\.onopen = \(\) => \{([\s\S]*?)\n {6}\};/.exec(hook);
  expect(open).not.toBeNull();
  // Unconditional: no flag gating the first open.
  expect(open![1]).toMatch(/^\s*resyncRef\.current\(\);\s*$/m);
  expect(hook).not.toMatch(/openedBefore/);
});
