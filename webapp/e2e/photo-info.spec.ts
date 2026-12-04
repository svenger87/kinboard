import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { photoTakenDateLabel, photoInfoSegments } from "../src/lib/photo-info";
import { placeNameFromPhotonFeature, type PhotonFeature } from "../src/lib/location-search";
import { clearPhotonCache, reversePhoton } from "../src/lib/photon-client";
import { attachPlaceNames, clearPhotoPlaceCache } from "../src/lib/photo-place";

/**
 * The screensaver's photo-information line: the day a photo was taken,
 * the place, its caption. The positions used here are a public
 * landmark's (the Space Needle) — no real photo's position belongs in
 * a test suite.
 */

test.describe("photoTakenDateLabel", () => {
  test("the day named is the day it was where the photo was taken", () => {
    // 16:30 UTC on March 13 is already March 14 in Kyoto (+9).
    expect(photoTakenDateLabel("2025-03-13T16:30:00.000Z", 9 * 3600, "en-US")).toBe(
      "Friday, March 14, 2025",
    );
    // And still March 13 behind the date line's other side (−8).
    expect(photoTakenDateLabel("2025-03-13T16:30:00.000Z", -8 * 3600, "en-US")).toBe(
      "Thursday, March 13, 2025",
    );
  });

  test("without an offset the day is the wall's own", () => {
    expect(photoTakenDateLabel("2025-03-14T12:00:00.000Z", null, "en-US")).toContain("March");
    expect(photoTakenDateLabel("2025-03-14T12:00:00.000Z", undefined, "en-US")).toContain("2025");
  });

  test("no date, no label", () => {
    expect(photoTakenDateLabel(null, null, "en-US")).toBeNull();
    expect(photoTakenDateLabel(undefined, 0, "en-US")).toBeNull();
    expect(photoTakenDateLabel("not a date", null, "en-US")).toBeNull();
  });
});

test.describe("photoInfoSegments", () => {
  test("date, place, caption — in that order, empties left out", () => {
    expect(
      photoInfoSegments({ dateLabel: "March 14, 2025", location: "Kyoto", description: "The market" }),
    ).toEqual(["March 14, 2025", "Kyoto", "The market"]);
    expect(photoInfoSegments({ dateLabel: "March 14, 2025", location: null, description: "" })).toEqual([
      "March 14, 2025",
    ]);
    expect(photoInfoSegments({})).toEqual([]);
    expect(photoInfoSegments({ location: "  " })).toEqual([]);
  });
});

test.describe("placeNameFromPhotonFeature", () => {
  const feature = (properties: PhotonFeature["properties"]): PhotonFeature => ({
    geometry: { coordinates: [-122.3493, 47.6205] },
    properties,
  });

  test("the town first, coarser levels after", () => {
    expect(placeNameFromPhotonFeature(feature({ city: "Seattle", state: "Washington", country: "United States" }))).toBe("Seattle");
    expect(placeNameFromPhotonFeature(feature({ locality: "Kirkland", city: undefined }))).toBe("Kirkland");
    expect(placeNameFromPhotonFeature(feature({ state: "Washington", country: "United States" }))).toBe("Washington");
    expect(placeNameFromPhotonFeature(feature({ country: "Japan" }))).toBe("Japan");
  });

  test("a feature with no name at any level gives none", () => {
    expect(placeNameFromPhotonFeature(feature({}))).toBeNull();
    expect(placeNameFromPhotonFeature({})).toBeNull();
  });
});

test.describe("reversePhoton", () => {
  test("asks Photon's reverse endpoint for the position, once per position per day", async () => {
    clearPhotonCache();
    const urls: string[] = [];
    const impl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(
        JSON.stringify({ features: [{ geometry: { coordinates: [-122.3493, 47.6205] }, properties: { city: "Seattle" } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const t0 = 1_700_000_000_000;
    const features = await reversePhoton(47.621, -122.349, impl, t0);
    expect(features).toHaveLength(1);
    expect(urls[0]).toContain("/reverse?lat=47.621&lon=-122.349");

    await reversePhoton(47.621, -122.349, impl, t0 + 60_000);
    expect(urls).toHaveLength(1);
  });
});

test.describe("attachPlaceNames", () => {
  const seattle = (async () =>
    new Response(
      JSON.stringify({ features: [{ geometry: { coordinates: [-122.3493, 47.6205] }, properties: { city: "Seattle" } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;

  test("one lookup per place, shared by the photos taken there; none for a photo without a position", async () => {
    clearPhotonCache();
    clearPhotoPlaceCache();
    let calls = 0;
    const counting = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      return seattle(input, init);
    }) as typeof fetch;

    const photos = await attachPlaceNames(
      [
        { id: "a", locationCoords: { lat: 47.6205, lng: -122.3493 } },
        { id: "b", locationCoords: { lat: 47.62051, lng: -122.34931 } },
        { id: "c", locationCoords: null },
      ],
      counting,
    );
    expect(calls).toBe(1);
    expect(photos.map((p) => p.locationName)).toEqual(["Seattle", "Seattle", null]);
  });

  test("a failed lookup is a photo without a place name, not a failure", async () => {
    clearPhotonCache();
    clearPhotoPlaceCache();
    const broken = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    const photos = await attachPlaceNames([{ id: "a", locationCoords: { lat: 47.6205, lng: -122.3493 } }], broken);
    expect(photos[0].locationName).toBeNull();
  });

  test("an outcome is remembered: a name for a day, a failure for half an hour", async () => {
    clearPhotonCache();
    clearPhotoPlaceCache();
    let calls = 0;
    const counting = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      return seattle(input, init);
    }) as typeof fetch;
    const photo = [{ id: "a", locationCoords: { lat: 47.6205, lng: -122.3493 } }];
    const t0 = 1_700_000_000_000;
    await attachPlaceNames(photo, counting, t0);
    await attachPlaceNames(photo, counting, t0 + 60_000);
    expect(calls).toBe(1);

    clearPhotonCache();
    clearPhotoPlaceCache();
    let failures = 0;
    const broken = (async () => {
      failures++;
      throw new Error("network down");
    }) as typeof fetch;
    await attachPlaceNames(photo, broken, t0);
    await attachPlaceNames(photo, broken, t0 + 10 * 60_000);
    expect(failures).toBe(1);
    await attachPlaceNames(photo, broken, t0 + 31 * 60_000);
    expect(failures).toBe(2);
  });
});

test.describe("the wiring", () => {
  const read = (path: string) => readFileSync(path, "utf8");

  test("the photo sources hand their dates to the screensaver", () => {
    const source = read("src/hooks/use-photo-source.ts");
    expect(source).toContain("takenAt: photo.takenAt");
    expect(source).toContain("takenAt: photo.dateCreated");
    expect(source).toContain("takenAt: photo.date");
    expect(source).toContain("location: photo.locationName");
  });

  test("the screensaver composes the line from the segments and honours the switch", () => {
    const saver = read("src/components/screensaver.tsx");
    expect(saver).toContain("photoInfoSegments");
    expect(saver).toContain("screensaverSettings.showPhotoInfo ?? true");
    expect(saver).toContain('data-testid="screensaver-photo-info"');
  });

  test("the iCloud route resolves names on the server and sends no coordinates", () => {
    const route = read("src/app/api/icloud/photos/route.ts");
    expect(route).toContain("attachPlaceNames");
    expect(route).toContain("locationName: photo.locationName");
    expect(route).not.toContain("locationCoords: photo.locationCoords");
  });

  test("the switch lives in Settings -> Screensaver and in the search index", () => {
    const page = read("src/app/settings/screensaver/page.tsx");
    expect(page).toContain('id="screensaver-photo-info"');
    expect(page).toContain('updateDisplayOption("showPhotoInfo"');
    const registry = read("src/lib/settings-search/registry.ts");
    expect(registry).toContain('anchor: "photo-info"');
    expect(registry).toContain("settings.screensaver.showPhotoInfoLabel");
  });
});
