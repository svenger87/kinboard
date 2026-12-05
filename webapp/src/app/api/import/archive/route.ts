import { NextRequest, NextResponse } from "next/server";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rm, rmdir, statfs } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import { POST as restoreDocument } from "../route";
import { createAdminClient } from "@/lib/db/server";
import { countFamilies, newFamilyRefusal } from "@/lib/family-gate";
import { clientIp, hitAnonymousLimit, hitLimit } from "@/lib/rate-limit";
import { PEER_HEADER } from "@/lib/client-ip";
import { verifySession } from "@/lib/session";
import { hasSessionCookie, sessionTokenFrom } from "@/lib/session-cookie";
import { crossOriginRefusal } from "@/lib/request-origin";
import { filesRoot } from "@/lib/files/store";
import { insecureTransportRefusal } from "@/lib/transport-guard";
import { withArchiveFiles } from "@/lib/backup/archive-context";
import {
  MAX_ARCHIVE_BYTES,
  MAX_DOCUMENT_BYTES,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  manifestFiles,
  manifestMismatch,
  parseEntryName,
  type StagedFile,
} from "@/lib/backup/archive";
import { ZipFormatError, readZip } from "@/lib/backup/zip";

// POST /api/import/archive — restore a family from a backup archive (the
// .zip "Download backup" makes; lib/backup/archive.ts), read as a stream.
//
// Outside proxy.ts on purpose (see its matcher): Next buffers a body for the
// proxy, up to 26 MB, and cuts off the rest without an error. So this route
// does the proxy's one check that matters here, the transport guard, itself.
//
// Who may call it. The same rule as /api/import, the one route a fresh
// install restores through: only while the server has no family, unless the
// operator allows new families (lib/family-gate.ts), metered the same way.
// But an archive can be gigabytes, and on a server that already has a family
// — one that allows new ones — a stranger should not be able to fill its
// disk: there an archive needs a signed-in device of this server. A plain JSON
// backup still needs none. Everywhere, one archive restore runs at a time,
// and none may leave the disk with less than MIN_FREE_BYTES (1 GiB) free.
//
// What comes in. The archive is read entry by entry, never held in memory:
// each file is written to a staging folder inside FILES_DIR (so it can be
// linked into place without a copy), with its SHA-256 worked out on the way.
// Refused: a name that is not files/<bucket>/<key> or the document (an
// absolute path, `..`, a folder, a bucket this server doesn't have), a name
// used twice, a compressed or encrypted entry, a file larger than a backup
// file can be, an archive that ends early (a truncated download), and once
// the document has been read, any file it doesn't list with exactly that
// size and hash. Nothing is restored until all of that has passed.
//
// No half family, no stray files. The family is made only after the whole
// archive has been read and checked, by /api/import's own restore, called in
// process with the archive's document. Its files are placed through the
// storage layer (lib/files/store.ts placeObject: under the new family's keys,
// never over an existing file), and when any insert fails that restore
// deletes the family and every file it placed. The staging folder goes in
// every case, and a staging folder left by a process that died mid-restore
// goes at the start of the next one.

const MIN_FREE_BYTES = 1024 ** 3;
const STAGING = ".restore";

let running = false;

function json(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function freeBytes(dir: string): Promise<{ free: number; floor: number }> {
  const s = await statfs(dir);
  return { free: s.bavail * s.bsize, floor: MIN_FREE_BYTES };
}

export async function POST(request: NextRequest) {
  const insecure = insecureTransportRefusal({ headers: request.headers, pathname: request.nextUrl.pathname });
  if (insecure) return json(insecure.body, insecure.status);

  // proxy.ts leaves this route out (its body is too large to buffer there), so
  // the check it makes for every other API request is made here: a
  // state-changing request that carries the session cookie has to come from a
  // Tiedenwerk page (lib/request-origin.ts).
  const crossOrigin = crossOriginRefusal({
    method: request.method,
    headers: request.headers,
    hasSessionCookie: hasSessionCookie(request.cookies),
    fallbackOrigin: request.nextUrl.origin,
  });
  if (crossOrigin) return json(crossOrigin.body, crossOrigin.status);

  // Shares the JSON restore's meter: three attempts a minute from one place.
  const ip = clientIp(request);
  const limit = hitAnonymousLimit(`import:ip:${ip}`, 3, 60_000);
  const globalLimit = hitLimit("global:import", 12, 60_000);
  if (limit.limited || globalLimit.limited) {
    return NextResponse.json(
      { error: "too many attempts, slow down" },
      { status: 429, headers: { "Retry-After": String(Math.ceil(Math.max(limit.retryAfterMs, globalLimit.retryAfterMs) / 1000)) } },
    );
  }

  const families = await countFamilies(createAdminClient());
  const refusal = newFamilyRefusal(families);
  if (refusal) return json(refusal.body, refusal.status);
  if (families !== 0 && !(await verifySession(sessionTokenFrom(request.cookies)))) {
    return json(
      {
        error: "sign_in_required",
        message: "This server already has a family. Restoring a backup archive here needs a signed-in device of this server.",
      },
      401,
    );
  }

  const root = filesRoot();
  if (!root) return json({ error: "storage_not_configured" }, 503);
  if (!request.body) return json({ error: "The backup archive is empty" }, 400);

  const declared = Number(request.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared)) {
    if (declared > MAX_ARCHIVE_BYTES) return json({ error: "The backup archive is larger than this server accepts" }, 413);
    const { free, floor } = await freeBytes(root);
    if (free - declared < floor) {
      return json({ error: "not_enough_space", message: "This server does not have enough free disk space for this backup." }, 507);
    }
  }

  if (running) return json({ error: "restore_running", message: "Another backup is being restored on this server. Try again when it has finished." }, 409);
  running = true;

  const stagingRoot = path.join(root, STAGING);
  const staging = path.join(stagingRoot, randomUUID());
  try {
    // Left by a process that died mid-restore: only one restore runs at a time.
    for (const old of await readdir(stagingRoot).catch(() => [] as string[])) {
      await rm(path.join(stagingRoot, old), { recursive: true, force: true });
    }
    await mkdir(staging, { recursive: true });

    const staged = new Map<string, StagedFile>();
    let documentText: string | null = null;
    try {
      for await (const entry of readZip(request.body, {
        maxEntryBytes: MAX_FILE_BYTES,
        entryLimit: (name) => (parseEntryName(name)?.kind === "document" ? MAX_DOCUMENT_BYTES : MAX_FILE_BYTES),
        maxEntries: MAX_ENTRIES,
        maxTotalBytes: MAX_ARCHIVE_BYTES,
      })) {
        const what = parseEntryName(entry.name);
        if (!what) throw new ZipFormatError(`${entry.name} has no place in a backup`);
        if (documentText !== null) throw new ZipFormatError("the archive has entries after its backup document");
        if (what.kind === "document") {
          const parts: Buffer[] = [];
          for await (const chunk of entry.body) parts.push(chunk);
          documentText = Buffer.concat(parts).toString("utf8");
          continue;
        }
        const { free, floor } = await freeBytes(root);
        if (free - entry.size < floor) {
          return json({ error: "not_enough_space", message: "This server does not have enough free disk space for this backup." }, 507);
        }
        const file = path.join(staging, String(staged.size));
        const sha = createHash("sha256");
        const out = createWriteStream(file, { flags: "wx" });
        try {
          for await (const chunk of entry.body) {
            sha.update(chunk);
            if (!out.write(chunk)) await once(out, "drain");
          }
        } finally {
          out.end();
          await once(out, "close");
        }
        staged.set(`${what.bucket}/${what.key}`, { bucket: what.bucket, key: what.key, file, size: entry.size, sha256: sha.digest("hex") });
      }
    } catch (err) {
      if (err instanceof ZipFormatError) return json({ error: `Not a usable backup archive: ${err.message}` }, 400);
      throw err;
    }

    if (documentText === null) return json({ error: "Not a usable backup archive: it has no backup document" }, 400);
    let doc: unknown;
    try {
      doc = JSON.parse(documentText);
    } catch {
      return json({ error: "Not a usable backup archive: its backup document is not valid JSON" }, 400);
    }
    const manifest = manifestFiles(doc);
    if (!manifest) return json({ error: "Not a usable backup archive: its backup document lists no files" }, 400);
    const mismatch = manifestMismatch(staged.values(), manifest);
    if (mismatch) return json({ error: `Not a usable backup archive: ${mismatch}` }, 400);

    // The restore itself: /api/import's, with the files beside it.
    const inner = new NextRequest(new URL("/api/import", request.url), {
      method: "POST",
      body: documentText,
      headers: {
        "content-type": "application/json",
        cookie: request.headers.get("cookie") ?? "",
        [PEER_HEADER]: request.headers.get(PEER_HEADER) ?? "",
      },
    });
    withArchiveFiles(inner, { get: (bucket, key) => staged.get(`${bucket}/${key}`)?.file });
    return await restoreDocument(inner);
  } catch (err) {
    console.error("import/archive: failed:", err);
    return json({ error: err instanceof Error ? err.message : "Restore failed" }, 500);
  } finally {
    // Placed files are links of their own; the staged names can go.
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    await rmdir(stagingRoot).catch(() => {}); // only when empty
    running = false;
  }
}
