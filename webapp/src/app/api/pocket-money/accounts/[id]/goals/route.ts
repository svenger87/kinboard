import { NextRequest, NextResponse } from "next/server";
import { apiError, logApiError } from "@/lib/api-error";
import { createAdminClient } from "@/lib/db/server";
import type { PocketMoneyGoalInsert } from "@/types/database";
import { familyIdFrom, accountInFamily } from "@/lib/family-scope";
import { familyMatchesSession, requireSession } from "@/lib/require-session";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  // The account this hangs off must belong to the caller's family. RLS is
  // off, so this check is the boundary — see lib/family-scope.
  const familyId = familyIdFrom(request);
  if (!familyId) {
    return NextResponse.json({ error: "family_id required" }, { status: 400 });
  }

  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }
  const supabase = createAdminClient();
  if (!(await accountInFamily(supabase, id, familyId))) {
    // Same answer for "not yours" and "doesn't exist", so ids can't be probed.
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const { data, error } = await supabase
    .from("pocket_money_goals")
    .select("*")
    .eq("account_id", id)
    // The service role bypasses the policy that hides binned goals.
    .is("deleted_at", null)
    .order("position", { ascending: true });

  if (error) {
    await logApiError("pocket-money/accounts/[id]/goals GET", error);
    return apiError("could not load the goals", "internal_error");
  }
  return NextResponse.json({ goals: data ?? [] });
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id: accountId } = await params;
  const body = (await request.json()) as Partial<PocketMoneyGoalInsert> & { family_id?: string };

  if (!body.name || !body.target_amount_cents || body.target_amount_cents <= 0) {
    return NextResponse.json({ error: "name + positive target_amount_cents required" }, { status: 400 });
  }

  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  // The account this hangs off must belong to the caller's family. RLS is
  // off, so this check is the boundary — see lib/family-scope.
  const familyId = familyIdFrom(request, body);
  if (!familyId) {
    return NextResponse.json({ error: "family_id required" }, { status: 400 });
  }

  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }
  const supabase = createAdminClient();
  if (!(await accountInFamily(supabase, accountId, familyId))) {
    // Same answer for "not yours" and "doesn't exist", so ids can't be probed.
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  // Determine next position. Binned goals count too, so one restored later
  // does not share its place with a newer goal.
  const { data: maxRow } = await supabase
    .from("pocket_money_goals")
    .select("position")
    .eq("account_id", accountId)
    .order("position", { ascending: false })
    .limit(1)
    .maybeSingle();

  // First active goal becomes is_primary by default. A goal in the recycle
  // bin is not one: it is gone from the child's page.
  const { data: existingActive } = await supabase
    .from("pocket_money_goals")
    .select("id")
    .eq("account_id", accountId)
    .eq("status", "active")
    .is("deleted_at", null)
    .limit(1);
  const isPrimary = !existingActive || existingActive.length === 0;

  // A binned goal keeps its is_primary flag, and the one-primary index does
  // not know about the bin: a binned primary would make this insert fail, and
  // come back from the bin as a second primary. It goes back as a plain goal.
  if (isPrimary) {
    const { error: demoteError } = await supabase
      .from("pocket_money_goals")
      .update({ is_primary: false })
      .eq("account_id", accountId)
      .eq("is_primary", true)
      .not("deleted_at", "is", null);
    if (demoteError) {
      await logApiError("pocket-money/accounts/[id]/goals POST", demoteError);
      return apiError("could not save the goal", "internal_error");
    }
  }

  const { data, error } = await supabase
    .from("pocket_money_goals")
    .insert({
      account_id: accountId,
      name: body.name,
      target_amount_cents: body.target_amount_cents,
      image_url: body.image_url ?? null,
      image_source: body.image_source ?? "url",
      position: (maxRow?.position ?? -1) + 1,
      is_primary: isPrimary,
    })
    .select()
    .single();

  if (error) {
    await logApiError("pocket-money/accounts/[id]/goals POST", error);
    return apiError("could not save the goal", "internal_error");
  }

  return NextResponse.json({ goal: data }, { status: 201 });
}
