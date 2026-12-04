/**
 * Synthetic EXIF for the photo specs: a TIFF block built from scratch, so a
 * test says exactly which tags a "photo" carries. No real photo's metadata
 * belongs in a suite — positions here are public landmarks'.
 */

export type ExifFixture = {
  /** IFD0 DateTime (0x0132): when the file was last changed. */
  modified?: string;
  /** DateTimeOriginal (0x9003). */
  original?: string;
  /** OffsetTimeOriginal (0x9011), e.g. "+09:00". */
  originalOffset?: string;
  /** DateTimeDigitized (0x9004). */
  digitized?: string;
  /** GPS: refs and D/M/S as [numerator, denominator] pairs. */
  gps?: {
    latRef?: string;
    lat?: [number, number][];
    lngRef?: string;
    lng?: [number, number][];
    /** Overrides the latitude's TIFF type (5, RATIONAL, by default). */
    latType?: number;
  };
  bigEndian?: boolean;
};

type Tag = { tag: number; type: number; count: number; data: Buffer };

/** D/M/S of a decimal degree, as the rationals a phone writes. */
export function dms(value: number): [number, number][] {
  const abs = Math.abs(value);
  const d = Math.floor(abs);
  const mFull = (abs - d) * 60;
  const m = Math.floor(mFull);
  const s = Math.round((mFull - m) * 60 * 10000);
  return [[d, 1], [m, 1], [s, 10000]];
}

export function exifBlock(f: ExifFixture): Buffer {
  const le = !f.bigEndian;
  const u16 = (n: number) => { const b = Buffer.alloc(2); if (le) b.writeUInt16LE(n); else b.writeUInt16BE(n); return b; };
  const u32 = (n: number) => { const b = Buffer.alloc(4); if (le) b.writeUInt32LE(n); else b.writeUInt32BE(n); return b; };
  const ascii = (tag: number, s: string): Tag => ({ tag, type: 2, count: s.length + 1, data: Buffer.from(s + "\0", "latin1") });
  const rationals = (tag: number, pairs: [number, number][], type = 5): Tag => ({
    tag, type, count: pairs.length, data: Buffer.concat(pairs.flatMap(([n, d]) => [u32(n), u32(d)])),
  });

  // Lays out IFDs one after another: [count][entries][next=0][data area].
  const layout = (tags: Tag[], at: number): { bytes: Buffer; end: number } => {
    const sorted = [...tags].sort((a, b) => a.tag - b.tag);
    const head = 2 + sorted.length * 12 + 4;
    let dataAt = at + head;
    const entries: Buffer[] = [];
    const data: Buffer[] = [];
    for (const t of sorted) {
      let value: Buffer;
      if (t.data.length <= 4) {
        value = Buffer.concat([t.data, Buffer.alloc(4 - t.data.length)]);
      } else {
        value = u32(dataAt);
        data.push(t.data);
        dataAt += t.data.length;
        if (t.data.length % 2) { data.push(Buffer.alloc(1)); dataAt += 1; }
      }
      entries.push(Buffer.concat([u16(t.tag), u16(t.type), u32(t.count), value]));
    }
    const bytes = Buffer.concat([u16(sorted.length), ...entries, u32(0), ...data]);
    return { bytes, end: at + bytes.length };
  };

  const exifTags: Tag[] = [];
  if (f.original !== undefined) exifTags.push(ascii(0x9003, f.original));
  if (f.digitized !== undefined) exifTags.push(ascii(0x9004, f.digitized));
  if (f.originalOffset !== undefined) exifTags.push(ascii(0x9011, f.originalOffset));
  const gpsTags: Tag[] = [];
  if (f.gps) {
    if (f.gps.latRef !== undefined) gpsTags.push(ascii(0x0001, f.gps.latRef));
    if (f.gps.lat) gpsTags.push(rationals(0x0002, f.gps.lat, f.gps.latType));
    if (f.gps.lngRef !== undefined) gpsTags.push(ascii(0x0003, f.gps.lngRef));
    if (f.gps.lng) gpsTags.push(rationals(0x0004, f.gps.lng));
  }

  // IFD0 first (its size does not depend on where the sub-IFDs land, since
  // pointers are fixed-size), then the Exif IFD, then the GPS IFD.
  const ifd0Tags = (exifAt: number, gpsAt: number): Tag[] => {
    const t: Tag[] = [];
    if (f.modified !== undefined) t.push(ascii(0x0132, f.modified));
    if (exifTags.length) t.push({ tag: 0x8769, type: 4, count: 1, data: u32(exifAt) });
    if (gpsTags.length) t.push({ tag: 0x8825, type: 4, count: 1, data: u32(gpsAt) });
    if (!t.length) t.push({ tag: 0x0112, type: 3, count: 1, data: u16(1) }); // Orientation, so IFD0 is not empty
    return t;
  };
  const probe = layout(ifd0Tags(0, 0), 8);
  const exif = layout(exifTags, probe.end);
  const gps = layout(gpsTags, exifTags.length ? exif.end : probe.end);
  const ifd0 = layout(ifd0Tags(probe.end, exifTags.length ? exif.end : probe.end), 8);

  const header = Buffer.concat([Buffer.from(le ? "II" : "MM", "latin1"), u16(42), u32(8)]);
  return Buffer.concat([
    Buffer.from("Exif\0\0", "latin1"),
    header,
    ifd0.bytes,
    exifTags.length ? exif.bytes : Buffer.alloc(0),
    gpsTags.length ? gps.bytes : Buffer.alloc(0),
  ]);
}

/** A JPEG with `exif` spliced in as its APP1 segment, right after SOI. */
export function jpegWithExif(jpeg: Buffer, exif: Buffer): Buffer {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error("not a JPEG");
  const len = Buffer.alloc(2);
  len.writeUInt16BE(exif.length + 2);
  return Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1]), len, exif, jpeg.subarray(2)]);
}

/** The Space Needle, Seattle — a public landmark, standing in for any photo's position. */
export const SPACE_NEEDLE = { lat: 47.62051, lng: -122.34928 };
