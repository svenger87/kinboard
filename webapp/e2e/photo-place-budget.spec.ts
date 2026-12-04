import { test, expect } from "@playwright/test";
import { placeNamesFor, PLACE_NAMES_BUDGET_MS, type FamilyPhotoRow } from "../src/lib/photo-facts";
import { clearPhotonCache } from "../src/lib/photon-client";
import { clearNominatimCache } from "../src/lib/nominatim-client";
import { clearPhotoPlaceCache } from "../src/lib/photo-place";

/**
 * GET /api/photos names each photo's place before it answers. With the
 * geocoders unreachable, every position waited out the connection timeouts
 * (5 s for Photon, then 5 s for Nominatim), four positions at a time, up to
 * 200 positions — the first list after a restart could take many minutes,
 * and the screensaver and Settings → Photos waited with it. The list now
 * waits a fixed budget, answers with the names it has, and the lookups still
 * running fill the cache for the next list.
 */

const row = (id: string, lat: number, lng: number): FamilyPhotoRow => ({
  id,
  storage_path: `fam/${id}.jpg`,
  thumbnail_path: null,
  byte_size: 1000,
  width: 32,
  height: 24,
  taken_at: null,
  taken_at_utc_offset_sec: null,
  taken_latitude: lat,
  taken_longitude: lng,
  uploaded_at: "2026-12-04T10:00:00.000Z",
});

const FAST = { lat: 47.621, lng: -122.349 }; // answers at once
const SLOW = { lat: 48.857, lng: 2.352 }; // answers after SLOW_MS

const SLOW_MS = 800;

/** Photon stub: the fast place at once, the slow one late. Counts calls. */
function geocoder() {
  const calls: string[] = [];
  const impl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const slow = url.includes(String(SLOW.lat));
    if (slow) await new Promise((r) => setTimeout(r, SLOW_MS));
    const properties = slow ? { city: "Paris", country: "France" } : { city: "Seattle", country: "United States" };
    return new Response(JSON.stringify({ features: [{ geometry: { coordinates: [0, 0] }, properties }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return { impl, calls };
}

test.beforeEach(() => {
  clearPhotonCache();
  clearNominatimCache();
  clearPhotoPlaceCache();
});

test("the list answers within its budget with the names it has; the rest are null", async () => {
  const g = geocoder();
  const rows = [row("a", FAST.lat, FAST.lng), row("b", SLOW.lat, SLOW.lng)];
  const started = Date.now();
  const names = await placeNamesFor(rows, true, async () => "en", g.impl, 200);
  const took = Date.now() - started;
  expect(took).toBeLessThan(SLOW_MS);
  expect(names.get("a")).toBe("Seattle, United States");
  expect(names.get("b")).toBeNull();
});

test("a name that was late is there from the cache on the next list, without asking again", async () => {
  const g = geocoder();
  const rows = [row("a", FAST.lat, FAST.lng), row("b", SLOW.lat, SLOW.lng)];
  await placeNamesFor(rows, true, async () => "en", g.impl, 200);
  const asked = g.calls.length;
  // The late lookup finishes in the background.
  await new Promise((r) => setTimeout(r, SLOW_MS + 200));
  const names = await placeNamesFor(rows, true, async () => "en", g.impl, 200);
  expect(names.get("b")).toBe("Paris, France");
  expect(g.calls.length).toBe(asked);
});

test("a second list while a lookup is still running joins it instead of asking again", async () => {
  const g = geocoder();
  const rows = [row("b", SLOW.lat, SLOW.lng)];
  await Promise.all([
    placeNamesFor(rows, true, async () => "en", g.impl, 100),
    placeNamesFor(rows, true, async () => "en", g.impl, 100),
  ]);
  expect(g.calls.filter((u) => u.includes(String(SLOW.lat)))).toHaveLength(1);
  await new Promise((r) => setTimeout(r, SLOW_MS + 100));
});

test("the route's default budget is a few seconds, not unbounded", () => {
  expect(PLACE_NAMES_BUDGET_MS).toBeGreaterThan(0);
  expect(PLACE_NAMES_BUDGET_MS).toBeLessThanOrEqual(5_000);
});
