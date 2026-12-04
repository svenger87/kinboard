import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { randomString } from "@/lib/secure-random";
import sharp from "sharp";
import { createAdminClient } from "@/lib/db/server";
import { readFile } from "node:fs/promises";
import { FilesNotConfiguredError, filesRoot, objectFile, putObject, removeObjects } from "@/lib/files/store";
import { familyMatchesSession, requireSession } from "@/lib/require-session";
import { checkPhotoUpload } from "@/lib/photo-upload-rules";
import { readPhotoExif, type PhotoExif } from "@/lib/photo-exif";
import { FAMILY_PHOTO_PUBLIC_COLUMNS, factsToFill } from "@/lib/photo-facts";

export const dynamic = "force-dynamic";

const BUCKET = "family-photos" as const;

/** Long edge of the stored thumbnail. Enough for a grid cell on a 4K panel. */
const THUMBNAIL_EDGE = 640;

const EXTENSION: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/avif": "avif",
};

type Db = ReturnType<typeof createAdminClient>;

/** The facts the photo's own EXIF holds; never throws (lib/photo-exif.ts). */
async function exifFacts(input: Buffer): Promise<PhotoExif> {
  try {
    const { exif } = await sharp(input).metadata();
    return readPhotoExif(exif ?? null);
  } catch {
    return readPhotoExif(null);
  }
}

/**
 * A photo the library already holds was uploaded again: add the date and
 * place its row is missing, from this upload's EXIF, and nothing else.
 * Each column is written only while it is still NULL (the `.is` filters),
 * so a value already there — or one a second upload at the same moment
 * wrote first — is never replaced. Returns which facts were added.
 */
async function fillMissingFacts(db: Db, id: string, input: Buffer): Promise<("date" | "place")[]> {
  const { data: row } = await db
    .from("family_photos")
    .select("taken_at, taken_latitude")
    .eq("id", id)
    .maybeSingle();
  if (!row) return [];
  const fill = factsToFill(row, await exifFacts(input));
  const filled: ("date" | "place")[] = [];
  if (fill.date) {
    const { data } = await db.from("family_photos").update(fill.date).eq("id", id).is("taken_at", null).select("id");
    if (data?.length) filled.push("date");
  }
  if (fill.place) {
    const { data } = await db.from("family_photos").update(fill.place).eq("id", id).is("taken_latitude", null).select("id");
    if (data?.length) filled.push("place");
  }
  await db.from("family_photos").update({ exif_read_at: new Date().toISOString() }).eq("id", id);
  return filled;
}

/**
 * A photo uploaded before migrations/109 has no content hash, so the
 * lookup by hash cannot recognise it. Its stored file is what this
 * route made of the upload — the same bytes in give the same bytes out —
 * so a row with no hash, the same size and the same dimensions whose
 * stored file is byte for byte the image just made is that photo. It is
 * given this upload's hash, so the next drop recognises it without the
 * comparison. A sharp that encodes differently since then finds no
 * match, and the photo is stored as a new one, as before this existed.
 */
async function adoptUnhashed(
  db: Db,
  familyId: string,
  normalised: Buffer,
  width: number | null,
  height: number | null,
  contentSha256: string,
): Promise<string | null> {
  const root = filesRoot();
  if (!root || width === null || height === null) return null;
  const { data: candidates } = await db
    .from("family_photos")
    .select("id, storage_path")
    .eq("family_id", familyId)
    .is("content_sha256", null)
    .eq("byte_size", normalised.byteLength)
    .eq("width", width)
    .eq("height", height)
    .limit(5);
  for (const candidate of candidates ?? []) {
    const file = objectFile(BUCKET, candidate.storage_path, root);
    if (!file) continue;
    const stored = await readFile(file).catch(() => null);
    if (!stored || !stored.equals(normalised)) continue;
    const { data } = await db
      .from("family_photos")
      .update({ content_sha256: contentSha256 })
      .eq("id", candidate.id)
      .is("content_sha256", null)
      .select("id");
    if (data?.length) return candidate.id;
  }
  return null;
}

/**
 * Upload one photo into the family's library. RFC-009 §3.3.
 *
 * The only way into the `family-photos` bucket: it has no client-facing write
 * policy, for the reasons migrations/061_storage_write_policies.sql records at
 * length. This route holds `createAdminClient()` (service_role, bypasses RLS)
 * and is therefore the thing that has to check the session and the family.
 */
export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  const formData = await request.formData();
  const file = formData.get("photo") as File | null;
  const familyId = formData.get("family_id") as string | null;

  if (!file) return NextResponse.json({ error: "no_file" }, { status: 400 });
  if (!familyId) return NextResponse.json({ error: "family_id_required" }, { status: 400 });
  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }

  // Same gate the browser applies before spending a minute on the upload, so
  // the two cannot drift. HEIC comes back with its own reason, because for an
  // iPhone household it is not an edge case but every photo they own.
  const check = checkPhotoUpload({ type: file.type, size: file.size });
  if (!check.ok) {
    return NextResponse.json({ error: check.reason, detail: check }, { status: 415 });
  }

  const input = Buffer.from(await file.arrayBuffer());

  // The library knows a photo by the bytes that were uploaded, before they
  // are rotated and re-encoded below (migrations/109). The browser hashes the
  // same bytes to skip the upload altogether; this is the answer that counts.
  const contentSha256 = createHash("sha256").update(input).digest("hex");

  const db = createAdminClient();

  // Before sharp spends a second on it. RFC-009 §4, M2.
  const { data: existing, error: lookupError } = await db
    .from("family_photos")
    .select("id")
    .eq("family_id", familyId)
    .eq("content_sha256", contentSha256)
    .maybeSingle();
  if (lookupError) {
    console.error("[photos/upload] duplicate lookup failed:", lookupError);
    return NextResponse.json({ error: "lookup_failed" }, { status: 500 });
  }
  if (existing) {
    // Still a duplicate — no second file is stored — but the upload may
    // know what the row does not: a photo uploaded before this route read
    // positions, dropped again, gains its place (and its date, if it had
    // none) here.
    const filled = await fillMissingFacts(db, existing.id, input);
    return NextResponse.json({ error: "duplicate", photoId: existing.id, filled }, { status: 409 });
  }

  let normalised: Buffer;
  let thumbnail: Buffer;
  let width: number | null = null;
  let height: number | null = null;
  let facts: PhotoExif;

  try {
    const source = sharp(input, { failOn: "error" });
    const metadata = await source.metadata();
    // Read before anything else touches the image: the re-encode below
    // keeps no metadata at all, so the stored file has no EXIF left.
    facts = readPhotoExif(metadata.exif ?? null);

    // `.rotate()` with no argument applies the EXIF orientation flag and drops
    // it, so the stored pixels are upright. This is done before measuring: a
    // photo whose EXIF says "rotate 90" is 4032x3024 on disk and 3024x4032 on
    // screen, and storing the wrong one of those would make every orientation
    // decision in RFC-009 §3.4 wrong for exactly the photos it exists for.
    normalised = await sharp(input, { failOn: "error" }).rotate().toBuffer();

    const rotated = await sharp(normalised).metadata();
    width = rotated.width ?? null;
    height = rotated.height ?? null;

    thumbnail = await sharp(normalised)
      .resize(THUMBNAIL_EDGE, THUMBNAIL_EDGE, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();

  } catch (err) {
    console.error("[photos/upload] decode failed:", err);
    return NextResponse.json({ error: "undecodable" }, { status: 415 });
  }

  const adopted = await adoptUnhashed(db, familyId, normalised, width, height, contentSha256);
  if (adopted) {
    const filled = await fillMissingFacts(db, adopted, input);
    return NextResponse.json({ error: "duplicate", photoId: adopted, filled }, { status: 409 });
  }

  const stamp = `${Date.now()}-${randomString(6)}`;
  const storagePath = `${familyId}/${stamp}.${EXTENSION[file.type] ?? "jpg"}`;
  const thumbnailPath = `${familyId}/${stamp}-thumb.webp`;

  try {
    await putObject(BUCKET, storagePath, normalised);
  } catch (err) {
    console.error("[photos/upload] storage error:", err);
    if (err instanceof FilesNotConfiguredError) {
      return NextResponse.json({ error: "storage_not_configured" }, { status: 503 });
    }
    return NextResponse.json({ error: "storage_failed" }, { status: 500 });
  }

  // A missing thumbnail is a degraded photo, not a failed upload — the row
  // falls back to the original. Storing the row anyway beats discarding a
  // photo somebody already waited for.
  let storedThumbnail: string | null = thumbnailPath;
  try {
    await putObject(BUCKET, thumbnailPath, thumbnail);
  } catch (err) {
    storedThumbnail = null;
    console.error("[photos/upload] thumbnail failed:", err);
  }

  const { data: row, error } = await db
    .from("family_photos")
    .insert({
      family_id: familyId,
      storage_path: storagePath,
      thumbnail_path: storedThumbnail,
      mime_type: file.type,
      byte_size: normalised.byteLength,
      width,
      height,
      taken_at: facts.takenAt,
      taken_at_utc_offset_sec: facts.takenAtUtcOffsetSec,
      // Already rounded to ~100 m by readPhotoExif; never logged, and the
      // answer below names its columns so it does not carry them either.
      taken_latitude: facts.position?.lat ?? null,
      taken_longitude: facts.position?.lng ?? null,
      exif_read_at: new Date().toISOString(),
      content_sha256: contentSha256,
    })
    .select(FAMILY_PHOTO_PUBLIC_COLUMNS)
    .single();

  if (error) {
    // Leave no orphan: the objects are useless without the row that names them.
    await removeObjects(BUCKET, [storagePath, thumbnailPath]).catch(() => {});
    // The same bytes arrived twice at once (two tabs, two screens): the
    // lookup above let both through and the unique index stopped the second.
    if (error.code === "23505" && /content_sha256/.test(error.message ?? "")) {
      return NextResponse.json({ error: "duplicate" }, { status: 409 });
    }
    console.error("[photos/upload] insert failed:", error);
    return NextResponse.json({ error: "insert_failed" }, { status: 500 });
  }

  return NextResponse.json({ photo: row });
}
