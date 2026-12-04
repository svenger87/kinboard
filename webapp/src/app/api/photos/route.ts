import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/db/server";
import { familyMatchesSession, requireSession } from "@/lib/require-session";
import { getLocale } from "next-intl/server";
import { signedObjectUrl } from "@/lib/files/signed";
import {
  FAMILY_PHOTO_LIST_COLUMNS,
  placeNamesFor,
  toClientPhotos,
  type FamilyPhotoRow,
} from "@/lib/photo-facts";

export const dynamic = "force-dynamic";

const BUCKET = "family-photos" as const;

/**
 * How long a signed photo URL lives.
 *
 * One hour: long enough that a screensaver cycling a library does not
 * re-sign every few minutes, short enough that a URL which leaks out of a
 * browser history or a shared screenshot stops working the same afternoon.
 * That trade is the whole reason the bucket is private (RFC-009 §3.1).
 */
const SIGNED_URL_TTL_SECONDS = 60 * 60;

/**
 * The family's uploaded library, newest first, with signed URLs attached,
 * and — when the family shows photo information on the screensaver — the
 * place each photo was taken, as a name.
 *
 * The positions are read here and stay here: they are resolved to "town,
 * country" in the language this request negotiated (lib/photo-place.ts,
 * the same resolver the iCloud route uses) and the response carries the
 * name alone (lib/photo-facts.ts builds every photo from named fields).
 */
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  const params = request.nextUrl.searchParams;
  const familyId = params.get("family_id");
  const limit = Math.min(Number(params.get("limit") ?? 200) || 200, 500);

  if (!familyId) return NextResponse.json({ error: "family_id_required" }, { status: 400 });
  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }

  const supabase = createAdminClient();

  const { data, error } = await supabase
    .from("family_photos")
    .select(FAMILY_PHOTO_LIST_COLUMNS)
    .eq("family_id", familyId)
    // Capture date where the camera gave one, upload order otherwise — the
    // same ordering the index is built for.
    .order("taken_at", { ascending: false, nullsFirst: false })
    .order("uploaded_at", { ascending: false })
    .limit(limit);

  if (error) {
    console.error("[photos] list failed:", error);
    return NextResponse.json({ error: "list_failed" }, { status: 500 });
  }

  const rows = (data ?? []) as unknown as FamilyPhotoRow[];
  if (rows.length === 0) return NextResponse.json({ photos: [], totalBytes: 0 });

  // Whether this family shows photo information (Settings -> Screensaver;
  // on unless switched off). A family that will not see the names does not
  // have its photos' positions sent to a geocoder for nothing.
  const { data: saverData } = await supabase
    .from("settings")
    .select("value")
    .eq("family_id", familyId)
    .eq("key", "screensaver")
    .maybeSingle();
  const saverSettings = (saverData as { value: { showPhotoInfo?: boolean } | null } | null)?.value ?? null;
  const showPhotoInfo = saverSettings?.showPhotoInfo !== false;

  // Names in the language this screen is reading, as the iCloud route does.
  const names = await placeNamesFor(rows, showPhotoInfo, () => getLocale());

  // Signed here, by the server, for an hour: the bucket is private, and the
  // page loads these as plain <img> sources (lib/files/signed.ts).
  const sign = (path: string) => signedObjectUrl(BUCKET, path, SIGNED_URL_TTL_SECONDS);
  const photos = toClientPhotos(rows, sign, names);

  return NextResponse.json({
    photos,
    // RFC-009 §5: the library is unbounded and lands on the self-hoster's
    // disk. No quota is imposed, but they are told what it costs.
    totalBytes: rows.reduce((sum, r) => sum + Number(r.byte_size ?? 0), 0),
  });
}
