import { NextRequest, NextResponse } from "next/server";
import { getLocale } from "next-intl/server";
import { createAdminClient } from "@/lib/db/server";
import { familyMatchesSession, requireSession } from "@/lib/require-session";
import { getSharedAlbumPhotos } from "@/lib/icloud-album";
import { PLACE_NAMES_BUDGET_MS } from "@/lib/photo-facts";
import { attachPlaceNames } from "@/lib/photo-place";

interface IcloudSettings {
  token: string;
  album_name?: string;
  format?: "legacy" | "cloudkit";
}

/**
 * Photos from the family's shared album.
 *
 * The URLs are Apple's own, signed and short-lived — roughly an hour — so they
 * are handed to the browser rather than proxied or cached. They are https, so
 * there is no mixed-content problem to solve, and the client re-fetches this
 * list often enough that a URL never goes stale in place.
 */
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  const params = request.nextUrl.searchParams;
  const familyId = params.get("family_id");
  const limit = Math.min(Number(params.get("limit") ?? 100) || 100, 500);

  if (!familyId) {
    return NextResponse.json({ error: "family_id is required" }, { status: 400 });
  }
  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }

  const supabase = createAdminClient();
  const { data } = await supabase
    .from("settings")
    .select("value")
    .eq("family_id", familyId)
    .eq("key", "icloud")
    .maybeSingle();

  const settings = (data as { value: IcloudSettings | null } | null)?.value ?? null;
  if (!settings?.token) {
    return NextResponse.json({ photos: [] });
  }

  // Whether this family shows photo information on the screensaver
  // (Settings -> Screensaver; on unless switched off). The place names
  // below are resolved only for a family that will see them — a board
  // that shows nothing should not have its photos' positions sent to a
  // geocoder for nothing.
  const { data: saverData } = await supabase
    .from("settings")
    .select("value")
    .eq("family_id", familyId)
    .eq("key", "screensaver")
    .maybeSingle();
  const saverSettings = (saverData as { value: { showPhotoInfo?: boolean } | null } | null)?.value ?? null;
  const showPhotoInfo = saverSettings?.showPhotoInfo !== false;

  try {
    const { streamName, photos } = await getSharedAlbumPhotos(settings.token, limit, settings.format ?? "legacy");
    // Place names are resolved in the language this screen is reading —
    // the request's negotiated locale — so a board in Chinese is given
    // Chinese names and one in English English ones, never a name in
    // the place's own script that the screen may not even be able to
    // draw.
    const locale = await getLocale();
    // The list waits only the shared budget for its names, as the
    // uploaded photos' list does: with a geocoder this network cannot
    // reach, waiting for all of them — up to 200 positions, each
    // costing its connection timeouts — made the first list after a
    // restart take minutes, and the screensaver waited with it. What
    // is not named by then is named from the cache on a later fetch;
    // the lookups carry on without the list.
    const named = showPhotoInfo
      ? await attachPlaceNames(photos, locale, undefined, Date.now(), { budgetMs: PLACE_NAMES_BUDGET_MS })
      : photos.map((photo) => ({ ...photo, locationName: null }));
    // The coordinates a name was resolved from stay on the server: the
    // client is handed the name and nothing else.
    return NextResponse.json({
      streamName,
      photos: named.map((photo) => ({
        id: photo.id,
        caption: photo.caption,
        dateCreated: photo.dateCreated,
        dateCreatedUtcOffsetSec: photo.dateCreatedUtcOffsetSec ?? null,
        locationName: photo.locationName,
        url: photo.url,
        width: photo.width,
        height: photo.height,
      })),
    });
  } catch (e) {
    // An album whose sharing was switched off should empty the screensaver,
    // not fill the log with stack traces every rotation.
    console.warn("[icloud] album read failed:", e instanceof Error ? e.message : e);
    return NextResponse.json({ photos: [] });
  }
}
