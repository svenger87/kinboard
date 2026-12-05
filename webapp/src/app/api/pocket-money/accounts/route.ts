import { NextRequest, NextResponse } from "next/server";
import { apiError, logApiError } from "@/lib/api-error";
import { createAdminClient } from "@/lib/db/server";
import type { PocketMoneyAccountInsert } from "@/types/database";
import { familyMatchesSession, requireSession } from "@/lib/require-session";
import { requireSettingsUnlock } from "@/lib/settings-pin";

export const dynamic = "force-dynamic";

// GET /api/pocket-money/accounts?family_id=X
//
// Every child's balance in one response — the per-account routes were already
// scoped, this collection was the way to read them all anyway.
export async function GET(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  const familyId = request.nextUrl.searchParams.get("family_id");
  if (!familyId) {
    return NextResponse.json({ error: "family_id required" }, { status: 400 });
  }

  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }

  const supabase = createAdminClient();

  // An account whose owner is in the recycle bin has to be left out by hand.
  // The row is still there — deleting a person cancels the cascade so a restore
  // brings their balance back — and this route reads with the service role,
  // which bypasses the policy that hides it everywhere else. Without this the
  // page renders a card with a balance and no name on it.
  const { data: binned } = await supabase
    .from("people")
    .select("id")
    .eq("family_id", familyId)
    .not("deleted_at", "is", null);
  const binnedIds = ((binned ?? []) as { id: string }[]).map((p) => p.id);

  let query = supabase
    .from("pocket_money_accounts")
    .select("*")
    .eq("family_id", familyId);
  if (binnedIds.length > 0) {
    query = query.not("person_id", "in", `(${binnedIds.join(",")})`);
  }

  const { data, error } = await query.order("created_at", { ascending: true });

  if (error) {
    await logApiError("pocket-money/accounts GET", error);
    return apiError("could not load the pocket-money accounts", "internal_error");
  }

  return NextResponse.json({ accounts: data ?? [] });
}

// POST /api/pocket-money/accounts  body: Partial<PocketMoneyAccountInsert>
export async function POST(request: NextRequest) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  const body = (await request.json()) as Partial<PocketMoneyAccountInsert>;

  if (!body.family_id || !body.person_id) {
    return NextResponse.json(
      { error: "family_id and person_id are required" },
      { status: 400 },
    );
  }

  if (!familyMatchesSession(auth.session, body.family_id)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }

  // Setting up a child's pocket-money account — picking the avatar, currency
  // and starting settings — is a parent's call, made from the settings
  // screen; the server checks for the PIN unlock rather than trusting that
  // the screen already asked.
  const locked = await requireSettingsUnlock(auth.session);
  if (locked) return locked;

  const supabase = createAdminClient();

  // Confirm the person exists, belongs to this family, and is_child = true.
  const { data: person, error: personErr } = await supabase
    .from("people")
    .select("id, family_id, is_child")
    .eq("id", body.person_id)
    // A person in the recycle bin is not there to open an account for.
    .is("deleted_at", null)
    .maybeSingle();

  if (personErr) {
    await logApiError("pocket-money/accounts POST", personErr);
    return apiError("could not save the pocket-money account", "internal_error");
  }
  if (!person) {
    return NextResponse.json({ error: "person not found" }, { status: 404 });
  }
  if (person.family_id !== body.family_id) {
    return NextResponse.json({ error: "person not in family" }, { status: 400 });
  }
  if (!person.is_child) {
    return NextResponse.json(
      { error: "person is not marked as a child; toggle is_child first" },
      { status: 400 },
    );
  }

  const { data, error } = await supabase
    .from("pocket_money_accounts")
    .insert({
      family_id: body.family_id,
      person_id: body.person_id,
      currency: body.currency ?? "EUR",
      apr_bps: body.apr_bps ?? 1000,
      weekly_allowance_cents: body.weekly_allowance_cents ?? 0,
      allowance_day_of_week: body.allowance_day_of_week ?? 0,
      max_balance_eligible_cents: body.max_balance_eligible_cents ?? 50_000,
      // The euros only: a child's creature is switched on separately, under
      // Settings -> Creatures & rewards (RFC-017), and lives on `creatures`.
    })
    .select()
    .single();

  if (error) {
    if ((error as { code?: string }).code === "23505") {
      return NextResponse.json({ error: "already_exists" }, { status: 409 });
    }
    await logApiError("pocket-money/accounts POST", error);
    return apiError("could not save the pocket-money account", "internal_error");
  }

  return NextResponse.json({ account: data }, { status: 201 });
}
