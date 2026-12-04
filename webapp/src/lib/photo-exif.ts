/**
 * What an uploaded photo's EXIF says about when and where it was taken.
 *
 * sharp hands the upload route the photo's raw EXIF block (a TIFF
 * structure, usually behind an "Exif\0\0" marker). This reads the five
 * tags the screensaver's photo line needs and nothing else:
 *
 *   DateTimeOriginal (0x9003)    the camera's clock when the shutter fired,
 *   OffsetTimeOriginal (0x9011)  that clock's UTC offset, when the camera
 *                                wrote one ("+09:00"),
 *   DateTimeDigitized (0x9004) and OffsetTimeDigitized (0x9012), the
 *                                same pair, read only when the first is
 *                                missing,
 *   GPSLatitude/Ref, GPSLongitude/Ref (GPS IFD 0x0001–0x0004).
 *
 * IFD0's DateTime (0x0132) is deliberately not read: it is when the file
 * was last changed — by an editor, an export, a phone's "duplicate" —
 * not when the photo was taken. The route used to pick up whichever date
 * came first in the raw bytes, which was usually that one.
 *
 * Defensive and bounded, because the bytes are whoever uploaded them:
 * three IFDs at most (IFD0, its Exif and GPS sub-IFDs — no chains, no
 * recursion, no maker notes), a cap on entries per IFD and on the block's
 * size, every offset checked against the buffer, every type checked
 * against the tag's. Anything doubtful yields null for that fact, never
 * a throw.
 *
 * A position is a family's own business: it is rounded to three decimals
 * (about 100 m) before it leaves this module, and a missing, malformed,
 * out-of-range or 0,0 position is refused. Nothing here logs.
 */

/** How far a position is rounded before it is stored. ~100 m. */
export const POSITION_DECIMALS = 3;

/** Larger than any real EXIF block (JPEG caps APP1 at 64 KiB). */
const MAX_EXIF_BYTES = 256 * 1024;
const MAX_IFD_ENTRIES = 512;

/** The widest UTC offsets in use (UTC−12 to UTC+14). */
const MAX_OFFSET_SEC = 14 * 3600;

export interface PhotoExif {
  /** When the photo was taken, as an ISO instant; see readPhotoExif. */
  takenAt: string | null;
  /** The camera clock's UTC offset in seconds, when the photo says. */
  takenAtUtcOffsetSec: number | null;
  /** Where it was taken, already rounded to POSITION_DECIMALS. */
  position: { lat: number; lng: number } | null;
}

const NOTHING: PhotoExif = { takenAt: null, takenAtUtcOffsetSec: null, position: null };

/**
 * A position rounded to three decimals, or null when it is not one:
 * not finite, out of range, or 0,0 — the "no fix" a camera writes when
 * it has none, which would otherwise name a spot in the Gulf of Guinea.
 */
export function roundedPosition(lat: unknown, lng: unknown): { lat: number; lng: number } | null {
  if (typeof lat !== "number" || typeof lng !== "number") return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  const f = 10 ** POSITION_DECIMALS;
  // `+ 0` turns a -0 into 0, so a rounded value prints and compares plainly.
  const rlat = Math.round(lat * f) / f + 0;
  const rlng = Math.round(lng * f) / f + 0;
  if (rlat === 0 && rlng === 0) return null;
  return { lat: rlat, lng: rlng };
}

/**
 * "YYYY:MM:DD HH:MM:SS" (the EXIF form, which `new Date()` does not parse)
 * as milliseconds since the epoch, reading the clock as if it were UTC.
 * Null for the all-zero "no date" and for any date that does not exist.
 */
export function exifClockMs(raw: string | null): number | null {
  if (!raw) return null;
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  if (y < 1800 || mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return null;
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  // Date.UTC rolls February 30 over into March; a real date comes back whole.
  const back = new Date(ms);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return ms;
}

/** "+09:00" / "-05:30" as seconds, or null for anything else. */
export function exifOffsetSec(raw: string | null): number | null {
  if (!raw) return null;
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(raw.trim());
  if (!m) return null;
  const minutes = Number(m[3]);
  if (minutes > 59) return null;
  const sec = (Number(m[2]) * 3600 + minutes * 60) * (m[1] === "-" ? -1 : 1);
  return Math.abs(sec) > MAX_OFFSET_SEC ? null : sec + 0;
}

// --- TIFF ---------------------------------------------------------------

const TYPE_ASCII = 2;
const TYPE_LONG = 4;
const TYPE_RATIONAL = 5;
const TYPE_IFD = 13;
const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8, 13: 4 };

interface Entry {
  type: number;
  count: number;
  /** Where the value's bytes start, relative to the TIFF header. */
  at: number;
}

class Tiff {
  constructor(
    private readonly view: DataView,
    private readonly little: boolean,
  ) {}

  private fits(at: number, len: number): boolean {
    return Number.isInteger(at) && at >= 0 && len >= 0 && at + len <= this.view.byteLength;
  }

  u16(at: number): number | null {
    return this.fits(at, 2) ? this.view.getUint16(at, this.little) : null;
  }

  u32(at: number): number | null {
    return this.fits(at, 4) ? this.view.getUint32(at, this.little) : null;
  }

  /** The IFD at `offset` as tag → entry, or null when it does not fit. */
  ifd(offset: number | null): Map<number, Entry> | null {
    if (offset === null || offset < 8) return null;
    const n = this.u16(offset);
    if (n === null || n === 0 || n > MAX_IFD_ENTRIES || !this.fits(offset + 2, n * 12)) return null;
    const entries = new Map<number, Entry>();
    for (let i = 0; i < n; i++) {
      const e = offset + 2 + i * 12;
      const tag = this.u16(e)!;
      const type = this.u16(e + 2)!;
      const count = this.u32(e + 4)!;
      const size = TYPE_SIZE[type];
      if (!size || count === 0 || count > MAX_EXIF_BYTES) continue;
      const len = size * count;
      const at = len <= 4 ? e + 8 : this.u32(e + 8)!;
      if (!this.fits(at, len)) continue;
      if (!entries.has(tag)) entries.set(tag, { type, count, at });
    }
    return entries;
  }

  /** A sub-IFD pointer's target. */
  pointer(entry: Entry | undefined): number | null {
    if (!entry || entry.count !== 1 || (entry.type !== TYPE_LONG && entry.type !== TYPE_IFD)) return null;
    return this.u32(entry.at);
  }

  ascii(entry: Entry | undefined, maxLen = 64): string | null {
    if (!entry || entry.type !== TYPE_ASCII || entry.count > maxLen) return null;
    let out = "";
    for (let i = 0; i < entry.count; i++) {
      const c = this.view.getUint8(entry.at + i);
      if (c === 0) break;
      if (c < 0x20 || c > 0x7e) return null;
      out += String.fromCharCode(c);
    }
    return out;
  }

  /** Three unsigned rationals — degrees, minutes, seconds — or null. */
  rationals3(entry: Entry | undefined): [number, number, number] | null {
    if (!entry || entry.type !== TYPE_RATIONAL || entry.count !== 3) return null;
    const out: number[] = [];
    for (let i = 0; i < 3; i++) {
      const num = this.u32(entry.at + i * 8);
      const den = this.u32(entry.at + i * 8 + 4);
      if (num === null || den === null || den === 0) return null;
      out.push(num / den);
    }
    return out as [number, number, number];
  }
}

/** One GPS coordinate from its D/M/S triple and N/S or E/W reference. */
function coordinate(dms: [number, number, number] | null, ref: string | null, positive: string, negative: string, max: number): number | null {
  if (!dms || (ref !== positive && ref !== negative)) return null;
  const [d, m, s] = dms;
  if (d > max || m >= 60 || s >= 60) return null;
  const value = d + m / 60 + s / 3600;
  if (value > max) return null;
  return ref === negative ? -value : value;
}

function openTiff(raw: Uint8Array): Tiff | null {
  let start = 0;
  // "Exif\0\0", the APP1 marker JPEG (and libvips, for every format) puts first.
  if (
    raw.length >= 6 &&
    raw[0] === 0x45 && raw[1] === 0x78 && raw[2] === 0x69 && raw[3] === 0x66 && raw[4] === 0 && raw[5] === 0
  ) {
    start = 6;
  }
  const length = Math.min(raw.length - start, MAX_EXIF_BYTES);
  if (length < 8) return null;
  const view = new DataView(raw.buffer, raw.byteOffset + start, length);
  const order = view.getUint16(0, false);
  const little = order === 0x4949 ? true : order === 0x4d4d ? false : null;
  if (little === null || view.getUint16(2, little) !== 42) return null;
  return new Tiff(view, little);
}

/**
 * The photo's taken-at instant and offset, and its rounded position.
 *
 * The instant: with an offset, the camera's clock reading minus that
 * offset — the real moment, which read back at the same offset is the
 * camera's day again. Without one (most cameras, older phones), the
 * clock reading stored as if it were UTC, which read back at offset 0
 * is likewise the camera's day; the offset is then null, and the photo
 * list reads null as 0 for an upload (use-photo-source.ts).
 */
export function readPhotoExif(raw: Uint8Array | null | undefined): PhotoExif {
  try {
    if (!raw || raw.length === 0) return NOTHING;
    const tiff = openTiff(raw);
    if (!tiff) return NOTHING;
    const ifd0 = tiff.ifd(tiff.u32(4));
    if (!ifd0) return NOTHING;

    let takenAt: string | null = null;
    let takenAtUtcOffsetSec: number | null = null;
    const exif = tiff.ifd(tiff.pointer(ifd0.get(0x8769)));
    if (exif) {
      for (const [dateTag, offsetTag] of [[0x9003, 0x9011], [0x9004, 0x9012]] as const) {
        const clock = exifClockMs(tiff.ascii(exif.get(dateTag)));
        if (clock === null) continue;
        const offset = exifOffsetSec(tiff.ascii(exif.get(offsetTag)));
        takenAt = new Date(clock - (offset ?? 0) * 1000).toISOString();
        takenAtUtcOffsetSec = offset;
        break;
      }
    }

    let position: PhotoExif["position"] = null;
    const gps = tiff.ifd(tiff.pointer(ifd0.get(0x8825)));
    if (gps) {
      const lat = coordinate(tiff.rationals3(gps.get(0x0002)), tiff.ascii(gps.get(0x0001), 2), "N", "S", 90);
      const lng = coordinate(tiff.rationals3(gps.get(0x0004)), tiff.ascii(gps.get(0x0003), 2), "E", "W", 180);
      if (lat !== null && lng !== null) position = roundedPosition(lat, lng);
    }

    return { takenAt, takenAtUtcOffsetSec, position };
  } catch {
    // A bounds check missed something: the photo simply has no facts.
    return NOTHING;
  }
}
