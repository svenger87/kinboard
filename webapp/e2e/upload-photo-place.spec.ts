import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import sharp from "sharp";
import { exifClockMs, exifOffsetSec, readPhotoExif, roundedPosition } from "../src/lib/photo-exif";
import {
  FAMILY_PHOTO_LIST_COLUMNS,
  FAMILY_PHOTO_PUBLIC_COLUMNS,
  factsToFill,
  placeNamesFor,
  toClientPhotos,
  type FamilyPhotoRow,
} from "../src/lib/photo-facts";
import { clearPhotonCache } from "../src/lib/photon-client";
import { clearNominatimCache } from "../src/lib/nominatim-client";
import { clearPhotoPlaceCache } from "../src/lib/photo-place";
import { photoTakenDateLabel } from "../src/lib/photo-info";
import { PhotoUploadQueue, type QueueDeps } from "../src/lib/photo-upload-queue";
import { SPACE_NEEDLE, dms, exifBlock, jpegWithExif, type ExifFixture } from "./helpers/exif-fixture";

/**
 * Where and when an uploaded photo was taken: the EXIF read at upload
 * (src/lib/photo-exif.ts), what is stored (migrations/111), what the photo
 * list sends (src/lib/photo-facts.ts, /api/photos), how the screensaver
 * reads it (use-photo-source.ts), and a second upload filling in what an
 * older row is missing.
 *
 * Every "photo" here is built from scratch (e2e/helpers/exif-fixture.ts);
 * the position is the Space Needle's. No real photo's metadata belongs in a
 * suite.
 */

const needleGps = (): NonNullable<ExifFixture["gps"]> => ({
  latRef: "N", lat: dms(SPACE_NEEDLE.lat), lngRef: "W", lng: dms(SPACE_NEEDLE.lng),
});
const read = (f: ExifFixture) => readPhotoExif(exifBlock(f));

let baseJpeg: Buffer;
test.beforeAll(async () => {
  baseJpeg = await sharp({ create: { width: 32, height: 24, channels: 3, background: "#808080" } }).jpeg().toBuffer();
});

test.describe("reading EXIF", () => {
  test("a JPEG's GPS position, through sharp as the route reads it, in both byte orders", async () => {
    for (const bigEndian of [false, true]) {
      const jpeg = jpegWithExif(baseJpeg, exifBlock({ original: "2025:03:14 21:30:00", gps: needleGps(), bigEndian }));
      const { exif } = await sharp(jpeg).metadata();
      expect(readPhotoExif(exif).position, `bigEndian=${bigEndian}`).toEqual({ lat: 47.621, lng: -122.349 });
    }
  });

  test("DateTimeOriginal, not the first date in the bytes (IFD0's DateTime is when the file was changed)", () => {
    const facts = read({ modified: "2026:01:02 03:04:05", original: "2025:03:14 21:30:00" });
    expect(facts.takenAt).toBe("2025-03-14T21:30:00.000Z");
    // What the old route did: the first YYYY:MM:DD HH:MM:SS anywhere in the block.
    const raw = exifBlock({ modified: "2026:01:02 03:04:05", original: "2025:03:14 21:30:00" }).toString("latin1");
    expect(raw.match(/\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}/)?.[0]).toBe("2026:01:02 03:04:05");
  });

  test("IFD0's DateTime alone is not a taken-at date; DateTimeDigitized stands in for a missing original", () => {
    expect(read({ modified: "2026:01:02 03:04:05" }).takenAt).toBeNull();
    expect(read({ digitized: "2024:07:01 08:00:00" }).takenAt).toBe("2024-07-01T08:00:00.000Z");
  });

  test("with OffsetTimeOriginal the instant is real, and the day shown is still the camera's", () => {
    // 21:30 in Seattle (−07:00) on March 14 is 04:30 UTC on March 15.
    const facts = read({ original: "2025:03:14 21:30:00", originalOffset: "-07:00" });
    expect(facts.takenAt).toBe("2025-03-15T04:30:00.000Z");
    expect(facts.takenAtUtcOffsetSec).toBe(-7 * 3600);
    expect(photoTakenDateLabel(facts.takenAt, facts.takenAtUtcOffsetSec ?? 0)).toBe("2025/03/14");
    // Kyoto, after midnight UTC's day turns: 08:00 +09:00 on the 14th is 23:00 UTC on the 13th.
    const kyoto = read({ original: "2025:03:14 08:00:00", originalOffset: "+09:00" });
    expect(kyoto.takenAt).toBe("2025-03-13T23:00:00.000Z");
    expect(photoTakenDateLabel(kyoto.takenAt, kyoto.takenAtUtcOffsetSec ?? 0)).toBe("2025/03/14");
  });

  test("without an offset the clock is stored as UTC with no offset, and read back at 0 it is the camera's day", () => {
    const facts = read({ original: "2025:03:14 23:30:00" });
    expect(facts.takenAt).toBe("2025-03-14T23:30:00.000Z");
    expect(facts.takenAtUtcOffsetSec).toBeNull();
    expect(photoTakenDateLabel(facts.takenAt, facts.takenAtUtcOffsetSec ?? 0)).toBe("2025/03/14");
  });

  test("dates and offsets that are not real are refused", () => {
    for (const bad of ["0000:00:00 00:00:00", "2025:02:30 10:00:00", "2025:13:01 10:00:00", "2025:03:14 24:00:00", "2025-03-14 10:00:00", "", "    :  :     :  :  "]) {
      expect(exifClockMs(bad), bad).toBeNull();
    }
    for (const bad of ["+9:00", "+15:00", "-14:30", "+09:60", "Z", "", "+0900"]) {
      expect(exifOffsetSec(bad), bad).toBeNull();
    }
    expect(exifOffsetSec("+14:00")).toBe(14 * 3600);
    expect(exifOffsetSec("-00:00")).toBe(0);
    // A bad offset leaves the clock reading as it was: stored as UTC, no offset.
    const facts = read({ original: "2025:03:14 21:30:00", originalOffset: "+25:00" });
    expect(facts).toMatchObject({ takenAt: "2025-03-14T21:30:00.000Z", takenAtUtcOffsetSec: null });
  });

  test("a position that is absent, malformed, out of range or 0,0 is refused", () => {
    const gps = needleGps();
    const cases: Record<string, ExifFixture["gps"] | undefined> = {
      "no GPS IFD": undefined,
      "latitude without its reference": { ...gps, latRef: undefined },
      "a reference that is neither N nor S": { ...gps, latRef: "X" },
      "a lowercase reference": { ...gps, lngRef: "w" },
      "no longitude": { ...gps, lng: undefined },
      "a zero denominator": { ...gps, lat: [[47, 1], [37, 0], [0, 1]] },
      "two rationals, not three": { ...gps, lat: [[47, 1], [37, 1]] },
      "minutes of 60": { ...gps, lat: [[47, 1], [60, 1], [0, 1]] },
      "latitude beyond 90": { ...gps, lat: [[91, 1], [0, 1], [0, 1]] },
      "longitude beyond 180": { ...gps, lng: [[180, 1], [30, 1], [0, 1]] },
      "SRATIONAL where RATIONAL belongs": { ...gps, latType: 10 },
      "0,0 — a camera with no fix": { latRef: "N", lat: [[0, 1], [0, 1], [0, 1]], lngRef: "E", lng: [[0, 1], [0, 1], [0, 1]] },
    };
    for (const [name, g] of Object.entries(cases)) {
      expect(read({ original: "2025:03:14 21:30:00", gps: g }).position, name).toBeNull();
    }
    // The control: the same builder with nothing broken gives a position.
    expect(read({ gps })).toMatchObject({ position: { lat: 47.621, lng: -122.349 } });
  });

  test("bytes that are not EXIF give nothing and never throw", () => {
    const good = exifBlock({ original: "2025:03:14 21:30:00", gps: needleGps() });
    const inputs: (Uint8Array | null | undefined)[] = [
      null, undefined, new Uint8Array(0), Buffer.from("Exif\0\0"), Buffer.from("not exif at all, just text"),
      Buffer.from("Exif\0\0II*\0\xff\xff\xff\xff", "latin1"), // IFD0 far beyond the end
      good.subarray(0, 40), // cut off inside IFD0
      good.subarray(0, good.length - 30), // cut off inside the GPS values
    ];
    for (let i = 0; i < 300; i++) {
      // Random bytes behind a valid header.
      const noise = Buffer.from(Array.from({ length: 64 + (i % 200) }, (_, j) => (i * 31 + j * 17) & 0xff));
      inputs.push(Buffer.concat([good.subarray(0, 14), noise]));
    }
    for (const raw of inputs) {
      const facts = readPhotoExif(raw);
      if (facts.position) {
        expect(Math.abs(facts.position.lat)).toBeLessThanOrEqual(90);
        expect(Math.abs(facts.position.lng)).toBeLessThanOrEqual(180);
      }
    }
    expect(readPhotoExif(good.subarray(0, 40)).position).toBeNull();
  });

  test("the stored file keeps no EXIF: sharp's re-encode drops the position, so old photos have nothing to backfill from", async () => {
    const jpeg = jpegWithExif(baseJpeg, exifBlock({ original: "2025:03:14 21:30:00", gps: needleGps() }));
    expect(readPhotoExif((await sharp(jpeg).metadata()).exif).position).not.toBeNull();
    // Exactly what the upload route stores.
    const stored = await sharp(jpeg, { failOn: "error" }).rotate().toBuffer();
    const after = await sharp(stored).metadata();
    expect(after.exif).toBeUndefined();
    expect(readPhotoExif(after.exif).position).toBeNull();
  });
});

test.describe("rounding", () => {
  test("three decimals, about 100 m, before anything is stored", () => {
    expect(roundedPosition(SPACE_NEEDLE.lat, SPACE_NEEDLE.lng)).toEqual({ lat: 47.621, lng: -122.349 });
    expect(roundedPosition(-33.85678, 151.21530)).toEqual({ lat: -33.857, lng: 151.215 });
    // No −0 creeps out of a value that rounds to zero on one axis.
    expect(Object.is(roundedPosition(-0.0004, 10)!.lat, 0)).toBe(true);
  });

  test("refuses what is not a position, including what only rounds to 0,0", () => {
    for (const [lat, lng] of [[NaN, 1], [1, Infinity], [90.0001, 0], [0, -180.5], [0, 0], [0.0004, -0.0004], ["47", "-122"]] as const) {
      expect(roundedPosition(lat, lng), `${lat},${lng}`).toBeNull();
    }
    expect(roundedPosition(90, 180)).toEqual({ lat: 90, lng: 180 });
  });

  test("the column's own scale rounds too, and the table refuses 0,0 and out-of-range", () => {
    const sql = readFileSync("docker/migrations/111_family_photos_place.sql", "utf8");
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS taken_latitude NUMERIC(5, 3)");
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS taken_longitude NUMERIC(6, 3)");
    expect(sql).toContain("NOT (taken_latitude = 0 AND taken_longitude = 0)");
    // A CHECK passes on NULL: half a position must be refused explicitly.
    expect(sql).toContain("taken_latitude IS NOT NULL AND taken_longitude IS NOT NULL");
    expect(sql).toContain("REVOKE ALL ON TABLE public.family_photos FROM authenticated;");
  });
});

test.describe("what the photo list sends", () => {
  const row = (over: Partial<FamilyPhotoRow> = {}): FamilyPhotoRow => ({
    id: "p1", storage_path: "fam/1.jpg", thumbnail_path: "fam/1-thumb.webp", byte_size: 1000, width: 32, height: 24,
    taken_at: "2025-03-15T04:30:00.000Z", taken_at_utc_offset_sec: -25200,
    taken_latitude: 47.621, taken_longitude: -122.349, uploaded_at: "2026-12-04T10:00:00.000Z", ...over,
  });
  const sign = (p: string) => `/signed/${p}`;

  test("the name, and never the coordinates", () => {
    const photos = toClientPhotos([row(), row({ id: "p2", taken_latitude: "47.621", taken_longitude: "-122.349" })], sign, new Map([["p1", "Seattle, United States"]]));
    expect(photos[0]).toMatchObject({ locationName: "Seattle, United States", takenAtUtcOffsetSec: -25200 });
    expect(photos[1].locationName).toBeNull();
    const json = JSON.stringify(photos);
    for (const leak of ["47.621", "122.349", "latitude", "longitude", "lat", "lng"]) expect(json).not.toContain(leak);
  });

  test("the upload answer names its columns, and they hold no position", () => {
    expect(FAMILY_PHOTO_PUBLIC_COLUMNS).not.toMatch(/latitude|longitude/);
    expect(FAMILY_PHOTO_LIST_COLUMNS).toContain("taken_latitude");
    const route = readFileSync("src/app/api/photos/upload/route.ts", "utf8");
    expect(route).toContain(".select(FAMILY_PHOTO_PUBLIC_COLUMNS)");
    expect(route).not.toContain('.select("*")');
    // Nothing positional reaches a log line.
    for (const line of route.split("\n").filter((l) => /console\./.test(l))) {
      expect(line).not.toMatch(/facts|position|lat|lng|exif/i);
    }
    const list = readFileSync("src/app/api/photos/route.ts", "utf8");
    expect(list).toContain(".select(FAMILY_PHOTO_LIST_COLUMNS)");
    expect(list).toContain("toClientPhotos(rows, sign, names)");
    expect(list).toContain("placeNamesFor(rows, showPhotoInfo, () => getLocale())");
    expect(list).toContain("saverSettings?.showPhotoInfo !== false");
  });

  const stub = (calls: string[]) =>
    (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(
        JSON.stringify({ features: [{ geometry: { coordinates: [-122.349, 47.621] }, properties: { city: "Seattle", country: "United States" } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

  test("with photo information on, names are resolved in the request's language", async () => {
    clearPhotonCache(); clearNominatimCache(); clearPhotoPlaceCache();
    const calls: string[] = [];
    const names = await placeNamesFor([row(), row({ id: "p2", taken_latitude: null, taken_longitude: null })], true, async () => "de", stub(calls));
    expect(names.get("p1")).toBe("Seattle, United States");
    expect(names.get("p2")).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("lang=de");
  });

  test("with photo information off, no position goes to any geocoder", async () => {
    clearPhotonCache(); clearNominatimCache(); clearPhotoPlaceCache();
    const calls: string[] = [];
    let asked = false;
    const names = await placeNamesFor([row()], false, async () => { asked = true; return "en"; }, stub(calls));
    expect(names.size).toBe(0);
    expect(calls).toEqual([]);
    expect(asked).toBe(false);
  });
});

test.describe("the screensaver's reading of an upload", () => {
  test("its own offset, or 0 when the camera wrote none, and the place as a name", () => {
    const source = readFileSync("src/hooks/use-photo-source.ts", "utf8");
    const upload = source.slice(source.indexOf('if (source === "upload")'), source.indexOf('if (source === "icloud")'));
    expect(upload).toContain("takenAtUtcOffsetSec: photo.takenAtUtcOffsetSec ?? 0");
    expect(upload).toContain("metadata: { location: photo.locationName ?? null }");
  });
});

test.describe("a photo uploaded again", () => {
  const facts = read({ original: "2025:03:14 21:30:00", originalOffset: "-07:00", gps: needleGps() });

  test("fills a missing date and place", () => {
    expect(factsToFill({ taken_at: null, taken_latitude: null }, facts)).toEqual({
      date: { taken_at: "2025-03-15T04:30:00.000Z", taken_at_utc_offset_sec: -25200 },
      place: { taken_latitude: 47.621, taken_longitude: -122.349 },
    });
  });

  test("never replaces a date or a place the row already has", () => {
    expect(factsToFill({ taken_at: "2020-01-01T00:00:00.000Z", taken_latitude: null }, facts)).toEqual({
      place: { taken_latitude: 47.621, taken_longitude: -122.349 },
    });
    expect(factsToFill({ taken_at: null, taken_latitude: 51.5 }, facts)).toEqual({
      date: { taken_at: "2025-03-15T04:30:00.000Z", taken_at_utc_offset_sec: -25200 },
    });
    expect(factsToFill({ taken_at: "2020-01-01T00:00:00.000Z", taken_latitude: "51.500" }, facts)).toEqual({});
    expect(factsToFill({ taken_at: null, taken_latitude: null }, readPhotoExif(null))).toEqual({});
  });

  test("the route writes each column only while it is still NULL, and still answers duplicate", () => {
    const route = readFileSync("src/app/api/photos/upload/route.ts", "utf8");
    expect(route).toContain('.update(fill.date).eq("id", id).is("taken_at", null)');
    expect(route).toContain('.update(fill.place).eq("id", id).is("taken_latitude", null)');
    expect(route).toContain('return NextResponse.json({ error: "duplicate", photoId: existing.id, filled }, { status: 409 });');
    // The pre-check lets a never-read photo through so it can be filled.
    const dup = readFileSync("src/app/api/photos/duplicates/route.ts", "utf8");
    expect(dup).toContain('.not("exif_read_at", "is", null)');
  });

  test("the folder drop says so for that file", async () => {
    const deps: QueueDeps<{ name: string; size: number }> = {
      hash: async (f) => f.name.padEnd(64, "0"),
      exists: async () => false,
      upload: async (f) => (f.name === "old" ? { kind: "duplicate", filled: true } : { kind: "duplicate" }),
    };
    const queue = new PhotoUploadQueue(deps);
    await queue.add([
      { file: { name: "old", size: 10 }, path: "a/old.jpg", type: "image/jpeg" },
      { file: { name: "same", size: 10 }, path: "a/same.jpg", type: "image/jpeg" },
    ]);
    const items = queue.getSnapshot().items;
    expect(items.map((i) => [i.status, i.reason ?? null])).toEqual([["duplicate", "filled"], ["duplicate", null]]);
    const en = JSON.parse(readFileSync("messages/en.json", "utf8"));
    expect(en.settings.photos.upload.status.duplicateFilled).toBeTruthy();
  });
});
