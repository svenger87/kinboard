import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { ZipFormatError, readZip, zipChunks, zipLength, type ZipSource } from "../src/lib/backup/zip";
import { DOCUMENT_NAME, manifestFiles, manifestMismatch, parseEntryName } from "../src/lib/backup/archive";


/**
 * The backup archive (#698): a ZIP written as a stream and read back as one
 * (lib/backup/zip.ts), and the rules for what may be in it
 * (lib/backup/archive.ts). The restore route's own checks against a real
 * server are in restore-series-live.spec.ts.
 */

const LIMITS = { maxEntryBytes: 1 << 20, maxEntries: 100_000, maxTotalBytes: 1 << 30 };

function source(name: string, bytes: Buffer): ZipSource {
  return { name, size: bytes.length, crc: async () => crc32(bytes), body: async function* () { yield bytes; } };
}

async function zip(entries: Array<[string, Buffer]>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const c of zipChunks(entries.map(([n, b]) => source(n, b)), new Date("2026-12-04T12:00:00Z"))) parts.push(c);
  return Buffer.concat(parts);
}

/** A stream that hands the bytes over in small, uneven pieces, as a network does. */
function streamOf(bytes: Buffer, piece = 7): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(c) {
      if (at >= bytes.length) return c.close();
      const n = Math.min(piece + (at % 13), bytes.length - at);
      c.enqueue(new Uint8Array(bytes.subarray(at, at + n)));
      at += n;
    },
  });
}

async function read(bytes: Buffer, limits = LIMITS): Promise<Array<[string, Buffer]>> {
  const out: Array<[string, Buffer]> = [];
  for await (const e of readZip(streamOf(bytes), limits)) {
    const parts: Buffer[] = [];
    for await (const c of e.body) parts.push(c);
    out.push([e.name, Buffer.concat(parts)]);
  }
  return out;
}

const FILES: Array<[string, Buffer]> = [
  ["files/family-photos/fam/1-a.jpg", Buffer.from("a".repeat(1000))],
  ["files/recipe-images/fam/2-b.png", Buffer.alloc(0)],
  [DOCUMENT_NAME, Buffer.from(JSON.stringify({ format: "tiedenwerk-export" }))],
];

/** What an unzip tool makes of it: Python's zipfile, which checks every CRC. */
function pythonReads(bytes: Buffer): string | null {
  const python = spawnSync("python3", ["-c", "print(1)"]);
  if (python.status !== 0) return null;
  const dir = mkdtempSync(join(tmpdir(), "backup-zip-"));
  try {
    writeFileSync(join(dir, "a.zip"), bytes);
    const r = spawnSync("python3", ["-I", "-c", "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(z.testzip() or 'ok', len(z.namelist()))", join(dir, "a.zip")], { encoding: "utf8" });
    return (r.stdout || r.stderr).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.describe("the archive container", () => {
  test("what is written reads back the same, as a stream, and its length was known up front", async () => {
    const bytes = await zip(FILES);
    expect(bytes.length).toBe(zipLength(FILES.map(([name, b]) => ({ name, size: b.length }))));
    expect(await read(bytes)).toEqual(FILES);
  });

  test("an ordinary unzip tool opens it", async () => {
    const result = pythonReads(await zip(FILES));
    test.skip(result === null, "no python3 here");
    expect(result).toBe("ok 3");
  });

  test("with more entries than a plain ZIP can count, the ZIP64 records carry them", async () => {
    const many: Array<[string, Buffer]> = Array.from({ length: 70_000 }, (_, i) => [`files/recipe-images/f/${i}.jpg`, Buffer.from([i & 255])]);
    const bytes = await zip(many);
    expect(bytes.length).toBe(zipLength(many.map(([name, b]) => ({ name, size: b.length }))));
    const result = pythonReads(bytes);
    test.skip(result === null, "no python3 here");
    expect(result).toBe("ok 70000");
  });

  test("a file that changes while it is written aborts the archive", async () => {
    const liar: ZipSource = { name: "x", size: 3, crc: async () => crc32(Buffer.from("abc")), body: async function* () { yield Buffer.from("abd"); } };
    await expect(async () => {
      for await (const chunk of zipChunks([liar])) void chunk;
    }).rejects.toThrow(/changed while it was written/);
  });

  test("a truncated archive is refused, wherever it was cut", async () => {
    const bytes = await zip(FILES);
    for (const cut of [10, 40, 600, bytes.length - 200]) {
      await expect(read(bytes.subarray(0, cut)), `cut at ${cut}`).rejects.toThrow(ZipFormatError);
    }
  });

  test("a changed byte is caught by the entry's checksum", async () => {
    const bytes = await zip(FILES);
    const at = bytes.indexOf("aaaa");
    bytes[at + 10] = 0x62;
    await expect(read(bytes)).rejects.toThrow(/damaged/);
  });

  test("a name used twice is refused", async () => {
    const bytes = await zip([FILES[0], FILES[0]]);
    await expect(read(bytes)).rejects.toThrow(/twice/);
  });

  test("a compressed, encrypted or descriptor-sized entry is refused", async () => {
    for (const [offset, value] of [[8, 8], [6, 0x0801], [6, 0x0808]] as const) {
      const bytes = await zip(FILES);
      bytes.writeUInt16LE(value, offset);
      await expect(read(bytes)).rejects.toThrow(ZipFormatError);
    }
  });

  test("an entry larger than the limit is refused before it is read", async () => {
    const bytes = await zip(FILES);
    await expect(read(bytes, { ...LIMITS, maxEntryBytes: 999 })).rejects.toThrow(/larger than/);
    await expect(read(bytes, { ...LIMITS, maxTotalBytes: 999 })).rejects.toThrow(/larger than/);
    await expect(read(bytes, { ...LIMITS, maxEntries: 2 })).rejects.toThrow(/too many/);
  });

  test("something that is not a ZIP at all", async () => {
    await expect(read(Buffer.from('{"format":"tiedenwerk-export"}'))).rejects.toThrow(ZipFormatError);
  });
});

test.describe("what may be in it", () => {
  test("only the document and files/<bucket>/<key> of a bucket this server has", () => {
    expect(parseEntryName(DOCUMENT_NAME)).toEqual({ kind: "document" });
    expect(parseEntryName("files/family-photos/fam/1-a.jpg")).toEqual({ kind: "file", bucket: "family-photos", key: "fam/1-a.jpg" });
    for (const bad of [
      "/etc/passwd",
      "files/family-photos/../../etc/passwd",
      "files/family-photos/fam/../../x",
      "files/family-photos/./x",
      "files/family-photos/fam\\..\\x",
      "files/family-photos/",
      "files/family-photos/fam/",
      "files/nope/x.jpg",
      "files/.restore/x",
      "../tiedenwerk-backup.json",
      "other.txt",
      "files/family-photos/a\u0000b",
    ]) {
      expect(parseEntryName(bad), bad).toBeNull();
    }
  });

  test("every file must be in the document's list, with its size and hash", () => {
    const sha = "a".repeat(64);
    const manifest = manifestFiles({ storage: { files: [{ bucket: "family-photos", path: "fam/1.jpg", size: 3, sha256: sha }] } })!;
    const staged = { bucket: "family-photos", key: "fam/1.jpg", file: "/s/0", size: 3, sha256: sha };
    expect(manifestMismatch([staged], manifest)).toBeNull();
    expect(manifestMismatch([{ ...staged, sha256: "b".repeat(64) }], manifest)).toMatch(/checksum/);
    expect(manifestMismatch([{ ...staged, size: 4 }], manifest)).toMatch(/checksum/);
    expect(manifestMismatch([{ ...staged, key: "fam/2.jpg" }], manifest)).toMatch(/not listed/);
    // Listed but absent is not a mismatch: the restore falls back to the disk.
    expect(manifestMismatch([], manifest)).toBeNull();
    expect(manifestFiles({ storage: {} })).toBeNull();
    expect(manifestFiles({ storage: { files: [{ bucket: "x" }] } })).toBeNull();
  });
});

test("no request gets more time than Node's own limit: nothing widens the server's timeouts", () => {
  // Node's requestTimeout is server-wide: widening it for one upload widens
  // it for every slow client at once. The archive restore stays inside it.
  const fs = require("node:fs") as typeof import("node:fs");
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(e.name) && /\.(requestTimeout|headersTimeout)\s*=[^=]/.test(fs.readFileSync(p, "utf8"))) hits.push(p);
    }
  };
  walk(join(__dirname, "..", "src"));
  expect(hits).toEqual([]);
});
