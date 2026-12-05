import { NextRequest, NextResponse } from "next/server";
import { apiError, logApiError } from "@/lib/api-error";
import { createAdminClient } from "@/lib/db/server";
import type { PocketMoneyGoalUpdate } from "@/types/database";
import { familyIdFrom, rowInFamily, accountInFamily } from "@/lib/family-scope";
import { familyMatchesSession, requireSession } from "@/lib/require-session";

export const dynamic = "force-dynamic";

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await request.json()) as Partial<PocketMoneyGoalUpdate> & { family_id?: string };

  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  // A goal reaches its family through its account, so ownership is one hop
  // away — see lib/family-scope. RLS is off; this is the boundary.
  const familyId = familyIdFrom(request, body);
  if (!familyId) {
    return NextResponse.json({ error: "family_id required" }, { status: 400 });
  }

  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }

  const update: PocketMoneyGoalUpdate = {};
  if (body.name !== undefined) update.name = body.name;
  if (body.target_amount_cents !== undefined) update.target_amount_cents = body.target_amount_cents;
  if (body.image_url !== undefined) update.image_url = body.image_url;
  if (body.image_source !== undefined) update.image_source = body.image_source;
  if (body.position !== undefined) update.position = body.position;
  if (body.is_primary !== undefined) update.is_primary = body.is_primary;
  if (body.status !== undefined) update.status = body.status;

  if (Object.keys(update).length === 0) {
    return NextResponse.json({ error: "no updatable fields provided" }, { status: 400 });
  }

  const supabase = createAdminClient();
  if (!(await rowInFamily(supabase, "pocket_money_goals", id, familyId))) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  // If we're setting is_primary=true, first unset any existing primary on this account.
  if (update.is_primary === true) {
    const { data: goal } = await supabase
      .from("pocket_money_goals")
      .select("account_id")
      .eq("id", id)
      .maybeSingle();
    if (goal) {
      // Exclude the row we're about to flip to true, so there's never a
      // moment where the partial UNIQUE index sees zero primary goals
      // (which would also briefly de-orient the kid view's progress bar).
      // Binned goals are included on purpose: the one-primary index counts
      // them, and one restored later must not come back as a second primary.
      await supabase
        .from("pocket_money_goals")
        .update({ is_primary: false })
        .eq("account_id", goal.account_id)
        .eq("status", "active")
        .neq("id", id);
    }
  }

  const { data, error } = await supabase
    .from("pocket_money_goals")
    .update(update)
    .eq("id", id)
    .select()
    .maybeSingle();

  if (error) {
    await logApiError("pocket-money/goals/[id] PATCH", error);
    return apiError("could not save the goal", "internal_error");
  }
  if (!data) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ goal: data });
}

/**
 * Delete a goal.
 *
 * There was previously no way to remove a goal at all — not from the API
 * and not from any screen — so a mistyped or abandoned goal stayed on a
 * child's page permanently.
 *
 * The delete is soft: the trigger moves the goal to the recycle bin, and a
 * restore brings it back with its transactions still pointing at it. They
 * are left alone here for that reason. When the bin is emptied, the foreign
 * key (`related_goal_id … ON DELETE SET NULL`) detaches them, so the money
 * history stays intact and only the goal disappears.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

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

  const { data: goal } = await supabase
    .from("pocket_money_goals")
    .select("id, account_id")
    .eq("id", id)
    // A goal already in the bin is not found: the trigger lets a second
    // delete through as a purge, which is the bin's job, not this route's.
    .is("deleted_at", null)
    .maybeSingle();

  // Not found and not yours answer identically, so a caller can't tell
  // which goal ids exist by probing.
  if (!goal || !(await accountInFamily(supabase, goal.account_id, familyId))) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  const { error } = await supabase
    .from("pocket_money_goals")
    .delete()
    .eq("id", id);
  if (error) {
    await logApiError("pocket-money/goals/[id] DELETE", error);
    return apiError("could not delete the goal", "internal_error");
  }

  return NextResponse.json({ ok: true, account_id: goal.account_id });
}
