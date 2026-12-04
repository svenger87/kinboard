import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/db/server";
import { familyMatchesSession, requireSession } from "@/lib/require-session";

export const dynamic = "force-dynamic";

/** Hashes per request. The folder drop asks about one file at a time. */
const MAX_HASHES = 100;

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Which of these content hashes the family's library already holds.
 * RFC-009 §4, M2.
 *
 * Asked by the folder drop before it uploads a file, so dropping a folder a
 * second time — the way to carry on after a run that stopped halfway — sends
 * only the photos that are new instead of every byte again just to be told
 * "duplicate". /api/photos/upload checks the same thing itself and is the
 * answer that counts; this one only saves the trip.
 *
 * A photo whose EXIF this build has never read (uploaded before
 * migrations/111, exif_read_at NULL) is not reported, so the drop sends
 * it once more: the upload route still answers "duplicate" and stores
 * nothing new, but fills in the date and place the row is missing from
 * the original file. After that it is reported like any other.
 *
 * Answers for the caller's own family only, and only with hashes it was
 * given, so it tells nobody anything they didn't already have the bytes for.
 */
export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  const body = (await request.json().catch(() => null)) as { family_id?: unknown; hashes?: unknown } | null;
  const familyId = typeof body?.family_id === "string" ? body.family_id : null;
  if (!familyId) return NextResponse.json({ error: "family_id_required" }, { status: 400 });
  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }

  const hashes = Array.isArray(body?.hashes) ? body.hashes : null;
  if (!hashes || hashes.length === 0 || hashes.length > MAX_HASHES) {
    return NextResponse.json({ error: "hashes_required", max: MAX_HASHES }, { status: 400 });
  }
  if (!hashes.every((h): h is string => typeof h === "string" && SHA256_HEX.test(h))) {
    return NextResponse.json({ error: "invalid_hash" }, { status: 400 });
  }

  const { data, error } = await createAdminClient()
    .from("family_photos")
    .select("content_sha256")
    .eq("family_id", familyId)
    .in("content_sha256", hashes)
    .not("exif_read_at", "is", null);

  if (error) {
    console.error("[photos/duplicates] lookup failed:", error);
    return NextResponse.json({ error: "lookup_failed" }, { status: 500 });
  }

  const existing = [...new Set((data ?? []).map((row) => row.content_sha256).filter((h): h is string => !!h))];
  return NextResponse.json({ existing });
}
