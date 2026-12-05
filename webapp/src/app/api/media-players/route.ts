import { NextRequest, NextResponse } from "next/server";
import { apiError, logApiError } from "@/lib/api-error";
import { createAdminClient } from "@/lib/db/server";
import type { MediaPlayerInsert } from "@/types/database";
import { familyMatchesSession, requireSession } from "@/lib/require-session";
import { familyIdFrom } from "@/lib/family-scope";

export const dynamic = "force-dynamic";

// Mirrors the DB CHECK constraint in migrations/023_media_players.sql. Kept in
// sync by hand — Postgres has no ADD CONSTRAINT IF NOT EXISTS for CHECKs, so
// a new driver already means editing that migration; add it here too.
const VALID_DRIVERS = new Set(["home_assistant"]);

// GET /api/media-players?family_id=X
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  const familyId = familyIdFrom(request);
  if (!familyId) {
    return NextResponse.json({ error: "family_id required" }, { status: 400 });
  }
  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("media_players")
    .select("*")
    .eq("family_id", familyId)
    .order("position", { ascending: true });

  if (error) {
    await logApiError("media-players GET", error);
    return apiError("could not load the media players", "internal_error");
  }
  return NextResponse.json({ players: data ?? [] });
}

// POST /api/media-players  body: MediaPlayerInsert
export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  const body = (await request.json()) as Partial<MediaPlayerInsert>;
  const familyId = familyIdFrom(request, body);
  if (!familyId) {
    return NextResponse.json({ error: "family_id required" }, { status: 400 });
  }
  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }
  if (!body.nickname || !body.driver) {
    return NextResponse.json(
      { error: "nickname and driver are required" },
      { status: 400 },
    );
  }
  if (!VALID_DRIVERS.has(body.driver)) {
    return NextResponse.json({ error: `unknown driver: ${body.driver}` }, { status: 400 });
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("media_players")
    .insert({
      family_id: familyId,
      driver: body.driver,
      nickname: body.nickname,
      position: body.position ?? 0,
      config: body.config ?? {},
    })
    .select()
    .single();

  if (error) {
    await logApiError("media-players POST", error);
    return apiError("could not add the media player", "internal_error");
  }
  return NextResponse.json({ player: data });
}
