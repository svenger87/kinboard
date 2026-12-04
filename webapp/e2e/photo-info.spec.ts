import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { photoTakenDateLabel, composePhotoInfoLine } from "../src/lib/photo-info";
import {
  composePlaceLabel,
  placeNameFromPhotonFeature,
  placePartsFromNominatimAddress,
  placePartsFromPhotonFeature,
  type PhotonFeature,
} from "../src/lib/location-search";
import { clearPhotonCache, reversePhoton } from "../src/lib/photon-client";
import { clearNominatimCache, reverseNominatim } from "../src/lib/nominatim-client";
import { attachPlaceNames, clearPhotoPlaceCache } from "../src/lib/photo-place";

/**
 * The screensaver's photo-information line: the sentence saying when a
 * photo was taken and where, and its caption. The positions used here
 * are a public landmark's (the Space Needle) and a famous square's
 * (the Place de la Concorde) — no real photo's position belongs in a
 * test suite.
 */

test.describe("photoTakenDateLabel", () => {
  test("the day named is the day it was where the photo was taken", () => {
    // 16:30 UTC on March 13 is already March 14 in Kyoto (+9).
    expect(photoTakenDateLabel("2025-03-13T16:30:00.000Z", 9 * 3600)).toBe("2025/03/14");
    // And still March 13 behind the date line's other side (−8).
    expect(photoTakenDateLabel("2025-03-13T16:30:00.000Z", -8 * 3600)).toBe("2025/03/13");
  });

  test("the day is a number: no weekday, no month's name, zeroes padded", () => {
    const label = photoTakenDateLabel("2025-01-05T12:00:00.000Z", 0);
    expect(label).toBe("2025/01/05");
    expect(label).toMatch(/^\d{4}\/\d{2}\/\d{2}$/);
    expect(label).not.toMatch(/Friday|Thursday|Sunday|March|January/);
  });

  test("without an offset the day is the wall's own", () => {
    // Midday UTC, so the day is the same on either side of the date line
    // for any wall between UTC−11 and UTC+13.
    expect(photoTakenDateLabel("2025-03-14T12:00:00.000Z", null)).toBe("2025/03/14");
    expect(photoTakenDateLabel("2025-03-14T12:00:00.000Z", undefined)).toBe("2025/03/14");
  });

  test("an uploaded photo's clock reading keeps its own day at offset 0", () => {
    // The upload route stores EXIF's zone-less 23:30 as 23:30Z. Read at the
    // wall's zone, a Berlin wall would call it the next day; at 0 it stays.
    expect(photoTakenDateLabel("2025-03-14T23:30:00.000Z", 0)).toBe("2025/03/14");
    expect(photoTakenDateLabel("2025-03-14T00:15:00.000Z", 0)).toBe("2025/03/14");
  });

  test("no date, no label", () => {
    expect(photoTakenDateLabel(null, null)).toBeNull();
    expect(photoTakenDateLabel(undefined, 0)).toBeNull();
    expect(photoTakenDateLabel("not a date", null)).toBeNull();
  });
});

test.describe("composePhotoInfoLine", () => {
  // The wording a screen supplies, in its own language; English stands
  // in for all of them here.
  const templates = {
    withPlace: (date: string, place: string) => `Photo taken on ${date} in ${place}`,
    withoutPlace: (date: string) => `Photo taken on ${date}`,
  };

  test("the sentence first, the caption after it", () => {
    expect(
      composePhotoInfoLine(
        { dateLabel: "2025/03/14", location: "Paris, France", description: "The market" },
        templates,
      ),
    ).toEqual(["Photo taken on 2025/03/14 in Paris, France", "The market"]);
    expect(composePhotoInfoLine({ dateLabel: "2025/03/14", location: "Paris, France" }, templates)).toEqual([
      "Photo taken on 2025/03/14 in Paris, France",
    ]);
  });

  test("no place, the plainer sentence; no day, the place on its own", () => {
    expect(composePhotoInfoLine({ dateLabel: "2025/03/14", location: null, description: "" }, templates)).toEqual([
      "Photo taken on 2025/03/14",
    ]);
    expect(composePhotoInfoLine({ location: "Kyoto", description: "The market" }, templates)).toEqual([
      "Kyoto",
      "The market",
    ]);
  });

  test("nothing to say, no line", () => {
    expect(composePhotoInfoLine({}, templates)).toEqual([]);
    expect(composePhotoInfoLine({ location: "  " }, templates)).toEqual([]);
    expect(composePhotoInfoLine({ description: "The market" }, templates)).toEqual(["The market"]);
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

test.describe("the printed place: town and country", () => {
  const feature = (properties: PhotonFeature["properties"]): PhotonFeature => ({
    geometry: { coordinates: [2.3522, 48.8566] },
    properties,
  });
  const fromPhoton = (properties: PhotonFeature["properties"]) =>
    composePlaceLabel(placePartsFromPhotonFeature(feature(properties)));
  const fromNominatim = (address: Parameters<typeof placePartsFromNominatimAddress>[0]) =>
    composePlaceLabel(placePartsFromNominatimAddress(address));

  test("town and country together, from either service", () => {
    expect(fromPhoton({ city: "Paris", country: "France" })).toBe("Paris, France");
    expect(fromPhoton({ city: "Seattle", state: "Washington", country: "United States" })).toBe("Seattle, United States");
    expect(fromNominatim({ city: "Paris", country: "France" })).toBe("Paris, France");
    expect(fromNominatim({ town: "Kirkland", country: "United States" })).toBe("Kirkland, United States");
    expect(fromNominatim({ village: "Hallstatt", country: "Austria" })).toBe("Hallstatt, Austria");
  });

  test("a place that is its own country is named once", () => {
    expect(fromPhoton({ city: "Singapore", country: "Singapore" })).toBe("Singapore");
    expect(fromNominatim({ city: "Singapore", country: "Singapore" })).toBe("Singapore");
  });

  test("a name offered in two scripts is printed once, in the first", () => {
    // Nominatim, asked in Chinese, answers some fields with both
    // script forms joined by "; " — the country as "美国;美國". The
    // label must not name the country twice (the shapes below are
    // its real answers for Honolulu and Paris).
    expect(
      fromNominatim({ city: "檀香山", county: "Honolulu County", state: "夏威夷州", country: "美国;美國" }),
    ).toBe("檀香山, 美国");
    expect(
      fromNominatim({ city: "巴黎", state: "法兰西岛大区;法蘭西島大區", country: "法国;法國" }),
    ).toBe("巴黎, 法国");
    // The doubling can ride on the place level too, when no town is named.
    expect(fromNominatim({ state: "夏威夷州;夏威夷州", country: "美国;美國" })).toBe("夏威夷州, 美国");
  });

  test("the country is not repeated when a level already names it", () => {
    expect(
      fromNominatim({ city: "Honolulu", county: "Honolulu County", state: "Hawaii", country: "United States" }),
    ).toBe("Honolulu, United States");
    expect(fromNominatim({ state: "United States", country: "United States" })).toBe("United States");
    expect(fromPhoton({ city: "Singapore", country: "SINGAPORE" })).toBe("Singapore");
  });

  test("one level on its own is printed as it stands", () => {
    expect(fromPhoton({ country: "Japan" })).toBe("Japan");
    expect(fromPhoton({ state: "Washington", country: "United States" })).toBe("Washington, United States");
    expect(fromPhoton({ city: "Reykjavík" })).toBe("Reykjavík");
    expect(fromNominatim({ county: "King County" })).toBe("King County");
    expect(fromPhoton({})).toBeNull();
    expect(fromNominatim({})).toBeNull();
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
    const features = await reversePhoton(47.621, -122.349, "en", impl, t0);
    expect(features).toHaveLength(1);
    expect(urls[0]).toContain("/reverse?lat=47.621&lon=-122.349");
    expect(urls[0]).toContain("lang=en");

    await reversePhoton(47.621, -122.349, "en", impl, t0 + 60_000);
    expect(urls).toHaveLength(1);
  });
});

test.describe("reverseNominatim", () => {
  test("asks Nominatim's reverse endpoint the way its usage policy wants, once per position per day", async () => {
    clearNominatimCache();
    const seen: { url: string; userAgent: string | undefined }[] = [];
    const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), userAgent: new Headers(init?.headers).get("User-Agent") ?? undefined });
      return new Response(JSON.stringify({ address: { city: "Paris", country: "France" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const t0 = 1_700_000_000_000;
    const address = await reverseNominatim(48.857, 2.352, "en", impl, t0);
    expect(address).toEqual({ city: "Paris", country: "France" });
    expect(seen[0].url).toContain("nominatim.openstreetmap.org/reverse?lat=48.857&lon=2.352");
    expect(seen[0].url).toContain("format=jsonv2");
    expect(seen[0].url).toContain("zoom=10");
    expect(seen[0].url).toContain("addressdetails=1");
    expect(seen[0].url).toContain("accept-language=en");
    // The policy's price of admission: a User-Agent saying who is asking.
    expect(seen[0].userAgent).toContain("Tiedenwerk");

    await reverseNominatim(48.857, 2.352, "en", impl, t0 + 60_000);
    expect(seen).toHaveLength(1);
  });

  test("a position with no address — the middle of an ocean — is none, not an error", async () => {
    clearNominatimCache();
    const impl = (async () =>
      new Response(JSON.stringify({ error: "Unable to geocode" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    expect(await reverseNominatim(0.5, -25.5, "en", impl)).toBeNull();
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
    clearNominatimCache();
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
      "en",
      counting,
    );
    expect(calls).toBe(1);
    expect(photos.map((p) => p.locationName)).toEqual(["Seattle", "Seattle", null]);
  });

  test("a failed lookup is a photo without a place name, not a failure", async () => {
    clearPhotonCache();
    clearNominatimCache();
    clearPhotoPlaceCache();
    const broken = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    const photos = await attachPlaceNames([{ id: "a", locationCoords: { lat: 47.6205, lng: -122.3493 } }], "en", broken);
    expect(photos[0].locationName).toBeNull();
  });

  test("an outcome is remembered: a name for a day, a failure for half an hour", async () => {
    clearPhotonCache();
    clearNominatimCache();
    clearPhotoPlaceCache();
    let calls = 0;
    const counting = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      return seattle(input, init);
    }) as typeof fetch;
    const photo = [{ id: "a", locationCoords: { lat: 47.6205, lng: -122.3493 } }];
    const t0 = 1_700_000_000_000;
    await attachPlaceNames(photo, "en", counting, t0);
    await attachPlaceNames(photo, "en", counting, t0 + 60_000);
    expect(calls).toBe(1);

    clearPhotonCache();
    clearNominatimCache();
    clearPhotoPlaceCache();
    let photonCalls = 0;
    let nominatimCalls = 0;
    const broken = (async (input: RequestInfo | URL) => {
      if (String(input).includes("nominatim")) nominatimCalls++;
      else photonCalls++;
      throw new Error("network down");
    }) as typeof fetch;
    await attachPlaceNames(photo, "en", broken, t0);
    await attachPlaceNames(photo, "en", broken, t0 + 10 * 60_000);
    expect(photonCalls).toBe(1);
    expect(nominatimCalls).toBe(1);
    await attachPlaceNames(photo, "en", broken, t0 + 31 * 60_000);
    expect(photonCalls).toBe(2);
    expect(nominatimCalls).toBe(2);
  });
});

test.describe("the reserve geocoder", () => {
  const paris = { city: "Paris", country: "France" };
  const router = (photon: "down" | "nameless" | "answers") =>
    (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("nominatim")) {
        return new Response(JSON.stringify({ address: paris }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (photon === "down") throw new Error("connection timed out");
      if (photon === "nameless") {
        return new Response(
          JSON.stringify({ features: [{ geometry: { coordinates: [2.3522, 48.8566] }, properties: {} }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          features: [{ geometry: { coordinates: [2.3522, 48.8566] }, properties: { city: "Paris", country: "France" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

  test("Photon cannot answer — Nominatim names the place instead", async () => {
    clearPhotonCache();
    clearNominatimCache();
    clearPhotoPlaceCache();
    const urls: string[] = [];
    const base = router("down");
    const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      urls.push(String(input));
      return base(input, init);
    }) as typeof fetch;
    const photos = await attachPlaceNames([{ id: "a", locationCoords: { lat: 48.8566, lng: 2.3522 } }], "en", impl);
    expect(photos[0].locationName).toBe("Paris, France");
    // Photon was asked first, Nominatim second.
    expect(urls[0]).toContain("photon.komoot.io");
    expect(urls[1]).toContain("nominatim.openstreetmap.org");
    expect(urls).toHaveLength(2);
  });

  test("Photon answers with no name in it — Nominatim is still asked", async () => {
    clearPhotonCache();
    clearNominatimCache();
    clearPhotoPlaceCache();
    const photos = await attachPlaceNames(
      [{ id: "a", locationCoords: { lat: 48.8566, lng: 2.3522 } }],
      "en",
      router("nameless"),
    );
    expect(photos[0].locationName).toBe("Paris, France");
  });

  test("Photon names the place — Nominatim is not asked", async () => {
    clearPhotonCache();
    clearNominatimCache();
    clearPhotoPlaceCache();
    let nominatimCalls = 0;
    const base = router("answers");
    const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("nominatim")) nominatimCalls++;
      return base(input, init);
    }) as typeof fetch;
    const photos = await attachPlaceNames([{ id: "a", locationCoords: { lat: 48.8566, lng: 2.3522 } }], "en", impl);
    expect(photos[0].locationName).toBe("Paris, France");
    expect(nominatimCalls).toBe(0);
  });
});

test.describe("the language a place is named in", () => {
  // Stub geocoders answering the way the real services do when asked
  // in a language: Nominatim reads the preference in its URL and gives
  // that language's names. Photon is down, as it is from the author's
  // house, so Nominatim is the one answering.
  const bilingual = () => {
    const urls: string[] = [];
    const impl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("nominatim")) {
        const address = url.includes("accept-language=zh")
          ? { city: "巴黎", country: "法国" }
          : { city: "Paris", country: "France" };
        return new Response(JSON.stringify({ address }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error("connection timed out");
    }) as typeof fetch;
    return { impl, urls };
  };

  test("both geocoders are asked in the board's language, English behind it", async () => {
    clearPhotonCache();
    clearNominatimCache();
    clearPhotoPlaceCache();
    const { impl, urls } = bilingual();
    const photos = await attachPlaceNames([{ id: "a", locationCoords: { lat: 48.8566, lng: 2.3522 } }], "zh", impl);
    expect(photos[0].locationName).toBe("巴黎, 法国");
    // Photon keeps no Chinese names, so it is asked in English;
    // Nominatim is offered Chinese first, English behind it.
    expect(urls[0]).toContain("lang=en");
    expect(urls[1]).toContain("accept-language=zh,en");
  });

  test("a language Photon does keep is asked for as itself", async () => {
    clearPhotonCache();
    const urls: string[] = [];
    const impl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ features: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    await reversePhoton(48.857, 2.352, "fr", impl);
    expect(urls[0]).toContain("lang=fr");
  });

  test("names are remembered per language: two boards, two answers, no sharing", async () => {
    clearPhotonCache();
    clearNominatimCache();
    clearPhotoPlaceCache();
    const { impl, urls } = bilingual();
    const photo = [{ id: "a", locationCoords: { lat: 48.8566, lng: 2.3522 } }];
    expect((await attachPlaceNames(photo, "zh", impl))[0].locationName).toBe("巴黎, 法国");
    expect((await attachPlaceNames(photo, "en", impl))[0].locationName).toBe("Paris, France");
    // Each language was looked up for itself...
    expect(urls.filter((u) => u.includes("nominatim"))).toHaveLength(2);
    // ...and asking in Chinese again is answered from the memory.
    expect((await attachPlaceNames(photo, "zh", impl))[0].locationName).toBe("巴黎, 法国");
    expect(urls.filter((u) => u.includes("nominatim"))).toHaveLength(2);
  });
});

test.describe("attachPlaceNames with a budget: the iCloud list's wait", () => {
  const SLOW_MS = 800;

  /** Photon: Seattle at once, Paris only after SLOW_MS. Counts its calls. */
  function geocoder() {
    const calls: string[] = [];
    const impl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      const slow = url.includes("48.857");
      if (slow) await new Promise((r) => setTimeout(r, SLOW_MS));
      const properties = slow ? { city: "Paris", country: "France" } : { city: "Seattle", country: "United States" };
      return new Response(JSON.stringify({ features: [{ geometry: { coordinates: [0, 0] }, properties }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    return { impl, calls };
  }

  const photos = [
    { id: "fast", locationCoords: { lat: 47.621, lng: -122.349 } },
    { id: "slow", locationCoords: { lat: 48.857, lng: 2.352 } },
  ];

  test.beforeEach(() => {
    clearPhotonCache();
    clearNominatimCache();
    clearPhotoPlaceCache();
  });

  test("the answer comes back within the budget with the names it has; the rest are null", async () => {
    const g = geocoder();
    const started = Date.now();
    const named = await attachPlaceNames(photos, "en", g.impl, Date.now(), { budgetMs: 200 });
    expect(Date.now() - started).toBeLessThan(SLOW_MS);
    expect(named[0].locationName).toBe("Seattle, United States");
    expect(named[1].locationName).toBeNull();
  });

  test("a name that arrives after the budget is in the cache for the next list, without asking again", async () => {
    const g = geocoder();
    await attachPlaceNames(photos, "en", g.impl, Date.now(), { budgetMs: 200 });
    // The late lookup finishes in the background.
    await new Promise((r) => setTimeout(r, SLOW_MS + 200));
    const named = await attachPlaceNames(photos, "en", g.impl);
    expect(named[1].locationName).toBe("Paris, France");
    expect(g.calls).toHaveLength(2);
  });
});

test.describe("the wiring", () => {
  const read = (path: string) => readFileSync(path, "utf8");

  test("the photo sources hand their dates to the screensaver", () => {
    const source = read("src/hooks/use-photo-source.ts");
    expect(source).toContain("takenAt: photo.takenAt");
    // Uploads are read at their own offset, or at 0 when the camera wrote
    // none (the clock stored as UTC) — e2e/upload-photo-place.spec.ts.
    const upload = source.slice(source.indexOf('source === "upload"'));
    expect(upload.slice(0, 1400)).toContain("takenAtUtcOffsetSec: photo.takenAtUtcOffsetSec ?? 0");
    expect(source).toContain("takenAt: photo.dateCreated");
    expect(source).toContain("takenAt: photo.date");
    expect(source).toContain("location: photo.locationName");
  });

  test("the screensaver composes the line as a sentence and honours the switch", () => {
    const saver = read("src/components/screensaver.tsx");
    expect(saver).toContain("composePhotoInfoLine");
    expect(saver).toContain('t("photoTakenOnIn"');
    expect(saver).toContain('t("photoTakenOn"');
    expect(saver).toContain("screensaverSettings.showPhotoInfo ?? true");
    expect(saver).toContain('data-testid="screensaver-photo-info"');
    const en = read("messages/en.json");
    expect(en).toContain('"photoTakenOn"');
    expect(en).toContain('"photoTakenOnIn"');
  });

  test("the iCloud route resolves names on the server and sends no coordinates", () => {
    const route = read("src/app/api/icloud/photos/route.ts");
    expect(route).toContain("attachPlaceNames");
    expect(route).toContain("locationName: photo.locationName");
    expect(route).not.toContain("locationCoords: photo.locationCoords");
    // The names are resolved in the language the asking screen reads.
    expect(route).toContain("getLocale");
    // …and the list waits only the shared budget for them, as the
    // uploaded photos' list does, so a geocoder the network cannot
    // reach cannot hold the list — and the screensaver — for minutes
    // after a restart.
    expect(route).toContain("attachPlaceNames(photos, locale, undefined, Date.now(), { budgetMs: PLACE_NAMES_BUDGET_MS })");
    expect(route).toContain('import { PLACE_NAMES_BUDGET_MS } from "@/lib/photo-facts"');
  });

  test("the resolver asks Photon first and Nominatim when Photon cannot answer", () => {
    const place = read("src/lib/photo-place.ts");
    expect(place).toContain("await reversePhoton");
    expect(place).toContain("await reverseNominatim");
    expect(place.indexOf("await reversePhoton")).toBeLessThan(place.indexOf("await reverseNominatim"));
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
