import { NextRequest, NextResponse } from "next/server";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { GET as exportDocument } from "../route";
import { filesRoot, isBucket, objectFile } from "@/lib/files/store";
import { DOCUMENT_NAME, fileEntryName, ownStorageObject, type ManifestFile } from "@/lib/backup/archive";
import { zipChunks, zipLength, type ZipSource } from "@/lib/backup/zip";

// GET /api/export/archive?family_id=<uuid>
//
// "Download backup": one .zip holding the family's backup document (what GET
// /api/export answers, which also does the sign-in check) and every uploaded
// file its rows refer to (lib/backup/archive.ts has the layout).
//
// Streamed from disk: each file is read twice, once for its checksums (the
// ZIP header needs the CRC before the bytes, the document the SHA-256) and
// once into the response, so the second read mostly comes from the page
// cache and no file is ever held in memory. A file that changes while it is
// being sent aborts the download rather than finishing it wrong.
//
// The length is known before the first byte and sent as Content-Length, but
// Next 16 drops that header from a route's response (FORBIDDEN_HEADERS in
// next/dist/server/send-response.js), so a browser shows the amount
// downloaded so far rather than a percentage.

const PLACEHOLDER_SHA = "0".repeat(64);
const READ_CHUNK = 256 * 1024;

export async function GET(request: NextRequest) {
  const answer = await exportDocument(request);
  if (!answer.ok) return answer;
  const doc = (await answer.json()) as Record<string, unknown> & {
    exported_at: string;
    family?: { id?: unknown };
    storage?: { objects?: Array<{ table?: unknown; bucket?: unknown; path?: unknown }> };
  };
  // Asked for and checked against the session by the export itself.
  const familyId = request.nextUrl.searchParams.get("family_id") ?? "";

  const root = filesRoot();
  const files: Array<ManifestFile & { file: string }> = [];
  const missing: Array<{ bucket: string; path: string }> = [];
  const seen = new Set<string>();
  for (const o of doc.storage?.objects ?? []) {
    if (typeof o.bucket !== "string" || typeof o.path !== "string" || !isBucket(o.bucket)) continue;
    // The export lists only the family's own files; checked again here,
    // because this is where another family's bytes would leave the server.
    if (!ownStorageObject(familyId, o) || doc.family?.id !== familyId) continue;
    const id = `${o.bucket}/${o.path}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const file = root ? objectFile(o.bucket, o.path, root) : null;
    const info = file ? await stat(file).catch(() => null) : null;
    if (!file || !info?.isFile()) {
      missing.push({ bucket: o.bucket, path: o.path });
      continue;
    }
    files.push({ bucket: o.bucket, path: o.path, size: info.size, sha256: PLACEHOLDER_SHA, file });
  }

  const storage = {
    ...(doc.storage ?? {}),
    included: true,
    files: files.map(({ bucket, path, size, sha256 }) => ({ bucket, path, size, sha256 })),
    missing,
    note:
      missing.length > 0
        ? "The uploaded files are in this archive under files/, except those listed as missing: they were not on the server when it was made."
        : "The uploaded files are in this archive under files/.",
  };
  // The document goes last, its hashes filled in as the files go out; every
  // hash is 64 hex characters, so its length is known now.
  const document = { ...doc, storage };
  const documentLength = Buffer.byteLength(JSON.stringify(document));

  const entries = [
    ...files.map((f) => ({ name: fileEntryName(f.bucket, f.path), size: f.size })),
    { name: DOCUMENT_NAME, size: documentLength },
  ];
  const length = zipLength(entries);

  async function* sources(): AsyncGenerator<ZipSource> {
    for (const [i, f] of files.entries()) {
      yield {
        name: entries[i].name,
        size: f.size,
        crc: async () => {
          const sha = createHash("sha256");
          let crc = 0;
          for await (const chunk of createReadStream(f.file, { highWaterMark: READ_CHUNK })) {
            sha.update(chunk as Buffer);
            crc = crc32(chunk as Buffer, crc);
          }
          f.sha256 = sha.digest("hex");
          storage.files[i].sha256 = f.sha256;
          return crc;
        },
        body: () => createReadStream(f.file, { highWaterMark: READ_CHUNK }) as AsyncIterable<Uint8Array>,
      };
    }
    const bytes = Buffer.from(JSON.stringify(document));
    if (bytes.length !== documentLength) throw new Error("export: the backup document changed length");
    yield { name: DOCUMENT_NAME, size: bytes.length, crc: async () => crc32(bytes), body: async function* () { yield bytes; } };
  }

  const chunks = zipChunks(sources(), new Date(doc.exported_at));
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await chunks.next();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) {
        console.error("export/archive: aborted:", err);
        controller.error(err);
      }
    },
    async cancel() {
      await chunks.return(undefined);
    },
  });

  return new NextResponse(body, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Length": String(length),
      "Content-Disposition": `attachment; filename="tiedenwerk-backup-${doc.exported_at.slice(0, 10)}.zip"`,
      "Cache-Control": "no-store",
    },
  });
}
