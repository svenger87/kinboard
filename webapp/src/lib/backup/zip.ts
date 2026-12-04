import { crc32 } from "node:zlib";

/**
 * The backup archive's container: a ZIP, written and read as a stream.
 *
 * ZIP because it is the one archive Windows (Explorer) and macOS (Finder)
 * both open without anything installed; a .tar opens on macOS and on
 * Windows 11 only. And it can still be read front to back: every entry is
 * written *stored* (photos don't compress) with its CRC-32 and size in its
 * own header, never behind a data descriptor, so a reader knows where each
 * entry ends without the central directory at the end of the file. The
 * central directory is written all the same, with ZIP64 records once an
 * offset passes 4 GiB, so every unzip tool reads the file as a whole too.
 *
 * Only what this file writes is read back: stored entries with sizes in the
 * header. Anything else is refused rather than guessed at.
 */

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const END64 = 0x06064b50;
const LOCATOR64 = 0x07064b50;
const UTF8 = 0x0800;
const MAX32 = 0xffffffff;

export interface ZipEntryInfo {
  name: string;
  size: number;
}

interface Written extends ZipEntryInfo {
  crc: number;
  offset: number;
}

function dosTime(d: Date): { time: number; date: number } {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

function localHeader(name: Buffer, size: number, crc: number, when: { time: number; date: number }): Buffer {
  const h = Buffer.alloc(30);
  h.writeUInt32LE(LOCAL, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(UTF8, 6);
  h.writeUInt16LE(0, 8); // stored
  h.writeUInt16LE(when.time, 10);
  h.writeUInt16LE(when.date, 12);
  h.writeUInt32LE(crc >>> 0, 14);
  h.writeUInt32LE(size, 18);
  h.writeUInt32LE(size, 22);
  h.writeUInt16LE(name.length, 26);
  h.writeUInt16LE(0, 28);
  return Buffer.concat([h, name]);
}

function centralHeader(e: Written, when: { time: number; date: number }): Buffer {
  const name = Buffer.from(e.name, "utf8");
  const big = e.offset >= MAX32;
  const extra = big ? Buffer.alloc(12) : Buffer.alloc(0);
  if (big) {
    extra.writeUInt16LE(0x0001, 0);
    extra.writeUInt16LE(8, 2);
    extra.writeBigUInt64LE(BigInt(e.offset), 4);
  }
  const h = Buffer.alloc(46);
  h.writeUInt32LE(CENTRAL, 0);
  h.writeUInt16LE((3 << 8) | 45, 4); // made by: Unix, 4.5
  h.writeUInt16LE(big ? 45 : 20, 6);
  h.writeUInt16LE(UTF8, 8);
  h.writeUInt16LE(0, 10);
  h.writeUInt16LE(when.time, 12);
  h.writeUInt16LE(when.date, 14);
  h.writeUInt32LE(e.crc >>> 0, 16);
  h.writeUInt32LE(e.size, 20);
  h.writeUInt32LE(e.size, 24);
  h.writeUInt16LE(name.length, 28);
  h.writeUInt16LE(extra.length, 30);
  h.writeUInt16LE(0, 32); // comment
  h.writeUInt16LE(0, 34); // disk
  h.writeUInt16LE(0, 36); // internal attributes
  h.writeUInt32LE((0o100644 << 16) >>> 0, 38); // a regular file, rw-r--r--
  h.writeUInt32LE(big ? MAX32 : e.offset, 42);
  return Buffer.concat([h, name, extra]);
}

function centralSize(entries: ZipEntryInfo[], offsets: number[]): number {
  return entries.reduce((n, e, i) => n + 46 + Buffer.byteLength(e.name) + (offsets[i] >= MAX32 ? 12 : 0), 0);
}

function needsZip64(count: number, cdOffset: number, cdSize: number): boolean {
  return count >= 0xffff || cdOffset >= MAX32 || cdSize >= MAX32;
}

function endRecords(count: number, cdOffset: number, cdSize: number): Buffer {
  const parts: Buffer[] = [];
  const z64 = needsZip64(count, cdOffset, cdSize);
  if (z64) {
    const r = Buffer.alloc(56);
    r.writeUInt32LE(END64, 0);
    r.writeBigUInt64LE(BigInt(44), 4);
    r.writeUInt16LE(45, 12);
    r.writeUInt16LE(45, 14);
    r.writeUInt32LE(0, 16);
    r.writeUInt32LE(0, 20);
    r.writeBigUInt64LE(BigInt(count), 24);
    r.writeBigUInt64LE(BigInt(count), 32);
    r.writeBigUInt64LE(BigInt(cdSize), 40);
    r.writeBigUInt64LE(BigInt(cdOffset), 48);
    const l = Buffer.alloc(20);
    l.writeUInt32LE(LOCATOR64, 0);
    l.writeUInt32LE(0, 4);
    l.writeBigUInt64LE(BigInt(cdOffset + cdSize), 8);
    l.writeUInt32LE(1, 16);
    parts.push(r, l);
  }
  const e = Buffer.alloc(22);
  e.writeUInt32LE(END, 0);
  e.writeUInt16LE(0, 4);
  e.writeUInt16LE(0, 6);
  e.writeUInt16LE(z64 ? 0xffff : count, 8);
  e.writeUInt16LE(z64 ? 0xffff : count, 10);
  e.writeUInt32LE(z64 ? MAX32 : cdSize, 12);
  e.writeUInt32LE(z64 ? MAX32 : cdOffset, 16);
  e.writeUInt16LE(0, 20);
  parts.push(e);
  return Buffer.concat(parts);
}

/** The exact length of the archive these entries make, known before a byte of it is written. */
export function zipLength(entries: ZipEntryInfo[]): number {
  const offsets: number[] = [];
  let at = 0;
  for (const e of entries) {
    offsets.push(at);
    at += 30 + Buffer.byteLength(e.name) + e.size;
  }
  const cdSize = centralSize(entries, offsets);
  return at + cdSize + endRecords(entries.length, at, cdSize).length;
}

/**
 * One entry to write. `crc` is asked for before the header goes out (the
 * writer reads the file once for it, then streams it); `body` must yield
 * exactly `size` bytes with that CRC, or the archive is aborted rather than
 * finished wrong.
 */
export interface ZipSource extends ZipEntryInfo {
  crc: () => Promise<number>;
  body: () => AsyncIterable<Uint8Array>;
}

/** The archive, chunk by chunk. Holds one chunk of one file at a time. */
export async function* zipChunks(sources: AsyncIterable<ZipSource> | Iterable<ZipSource>, now = new Date()): AsyncGenerator<Uint8Array> {
  const when = dosTime(now);
  const written: Written[] = [];
  let at = 0;
  for await (const s of sources) {
    if (s.size >= MAX32) throw new Error(`zip: ${s.name} is too large for one entry`);
    const crc = await s.crc();
    const header = localHeader(Buffer.from(s.name, "utf8"), s.size, crc, when);
    written.push({ name: s.name, size: s.size, crc, offset: at });
    yield header;
    at += header.length;
    let sent = 0;
    let check = 0;
    for await (const chunk of s.body()) {
      sent += chunk.length;
      if (sent > s.size) throw new Error(`zip: ${s.name} grew while it was written`);
      check = crc32(chunk, check);
      yield chunk;
    }
    if (sent !== s.size || check >>> 0 !== crc >>> 0) throw new Error(`zip: ${s.name} changed while it was written`);
    at += sent;
  }
  const cdOffset = at;
  const central = written.map((e) => centralHeader(e, when));
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  for (const c of central) yield c;
  yield endRecords(written.length, cdOffset, cdSize);
}

// ---------------------------------------------------------------- reading

export class ZipFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZipFormatError";
  }
}

/** Reads exact byte counts off a stream, keeping only what was read ahead. */
class ByteReader {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private done = false;
  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  private async fill(n: number): Promise<boolean> {
    while (this.buffered < n && !this.done) {
      const { value, done } = await this.reader.read();
      if (done) this.done = true;
      else if (value.length > 0) {
        this.chunks.push(Buffer.from(value.buffer, value.byteOffset, value.length));
        this.buffered += value.length;
      }
    }
    return this.buffered >= n;
  }

  /** Exactly n bytes, or null if the stream ends first. */
  async take(n: number): Promise<Buffer | null> {
    if (!(await this.fill(n))) return null;
    const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
    const out = Buffer.from(all.subarray(0, n));
    const rest = all.subarray(n);
    this.chunks = rest.length ? [rest] : [];
    this.buffered = rest.length;
    return out;
  }

  /** n bytes as they arrive; throws if the stream ends first. */
  async *stream(n: number): AsyncGenerator<Buffer> {
    let left = n;
    while (left > 0) {
      if (this.buffered === 0 && !(await this.fill(1))) throw new ZipFormatError("the archive ends in the middle of a file");
      const head = this.chunks[0];
      if (head.length <= left) {
        this.chunks.shift();
        this.buffered -= head.length;
        left -= head.length;
        yield head;
      } else {
        this.chunks[0] = head.subarray(left);
        this.buffered -= left;
        yield head.subarray(0, left);
        left = 0;
      }
    }
  }

  /**
   * Read the rest (at most `cap` bytes) and say whether it ends with an
   * end-of-central-directory record (no comment: this writer writes none).
   */
  async endsWithEndRecord(start: Buffer | null, cap: number): Promise<boolean> {
    let tail = start ?? Buffer.alloc(0);
    let total = tail.length;
    for (;;) {
      const chunk = this.chunks.length ? this.chunks.shift()! : null;
      let next: Buffer | null = chunk;
      if (chunk) this.buffered -= chunk.length;
      else {
        const { value, done } = await this.reader.read();
        if (done) break;
        next = Buffer.from(value.buffer, value.byteOffset, value.length);
      }
      total += next!.length;
      if (total > cap) return false;
      tail = Buffer.concat([tail, next!]).subarray(-22);
    }
    return tail.length === 22 && tail.readUInt32LE(0) === END && tail.readUInt16LE(20) === 0;
  }

  cancel(): void {
    this.reader.cancel().catch(() => {});
  }
}

export interface ZipReadEntry {
  name: string;
  size: number;
  crc: number;
  /** The entry's bytes; must be read to the end before the next entry. */
  body: AsyncIterable<Buffer>;
}

export interface ZipReadLimits {
  /** Largest entry, in bytes; `entryLimit(name)` overrides it per name. */
  maxEntryBytes: number;
  entryLimit?: (name: string) => number;
  maxEntries: number;
  maxTotalBytes: number;
}

/**
 * The entries of an archive, read front to back from a stream. Stops at the
 * central directory. Refuses an encrypted or compressed entry, one whose size
 * follows it (a data descriptor), a name used twice, and an archive that ends
 * before its central directory (a truncated download).
 */
export async function* readZip(stream: ReadableStream<Uint8Array>, limits: ZipReadLimits): AsyncGenerator<ZipReadEntry> {
  const r = new ByteReader(stream.getReader());
  const seen = new Set<string>();
  let total = 0;
  try {
    for (;;) {
      const sig = await r.take(4);
      if (!sig) throw new ZipFormatError("the archive is incomplete: it ends before its table of contents");
      const kind = sig.readUInt32LE(0);
      if (kind === CENTRAL || kind === END) {
        // The table of contents. Everything is read already; it only has to
        // be there to its end, or the download was cut short.
        if (!(await r.endsWithEndRecord(kind === END ? sig : null, 64 * 1024 * 1024))) {
          throw new ZipFormatError("the archive is incomplete: its table of contents is cut short");
        }
        return;
      }
      if (kind !== LOCAL) throw new ZipFormatError("not a Tiedenwerk backup archive");
      const h = await r.take(26);
      if (!h) throw new ZipFormatError("the archive is incomplete");
      const flags = h.readUInt16LE(2);
      const method = h.readUInt16LE(4);
      const crc = h.readUInt32LE(10);
      const csize = h.readUInt32LE(14);
      const usize = h.readUInt32LE(18);
      const nameLen = h.readUInt16LE(22);
      const extraLen = h.readUInt16LE(24);
      if (flags & 0x0001) throw new ZipFormatError("encrypted entries are not supported");
      if (flags & 0x0008 || method !== 0 || csize !== usize || csize === MAX32) {
        throw new ZipFormatError("this archive was not made by Download backup (compressed or streamed entries)");
      }
      const nameBuf = await r.take(nameLen);
      const extra = extraLen ? await r.take(extraLen) : Buffer.alloc(0);
      if (!nameBuf || !extra) throw new ZipFormatError("the archive is incomplete");
      const name = nameBuf.toString("utf8");
      if (seen.has(name)) throw new ZipFormatError(`the archive holds ${name} twice`);
      seen.add(name);
      if (seen.size > limits.maxEntries) throw new ZipFormatError("the archive holds too many files");
      const cap = limits.entryLimit?.(name) ?? limits.maxEntryBytes;
      if (usize > cap) throw new ZipFormatError(`${name} is larger than a backup file can be`);
      total += usize;
      if (total > limits.maxTotalBytes) throw new ZipFormatError("the archive is larger than this server accepts");
      let consumed = false;
      const body = (async function* () {
        let check = 0;
        for await (const chunk of r.stream(usize)) {
          check = crc32(chunk, check);
          yield chunk;
        }
        if (check >>> 0 !== crc >>> 0) throw new ZipFormatError(`${name} is damaged (checksum)`);
        consumed = true;
      })();
      yield { name, size: usize, crc, body };
      if (!consumed) throw new Error("zip: an entry was not read to the end");
    }
  } finally {
    r.cancel();
  }
}
