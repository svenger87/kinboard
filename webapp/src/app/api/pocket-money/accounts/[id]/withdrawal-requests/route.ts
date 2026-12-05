import { NextRequest, NextResponse } from "next/server";
import { apiError, logApiError } from "@/lib/api-error";
import { createAdminClient } from "@/lib/db/server";
import type { PocketMoneyWithdrawalRequestInsert } from "@/types/database";
import type { WithdrawalStatus } from "@/lib/pocket-money/types";
import { familyIdFrom, accountInFamily } from "@/lib/family-scope";
import { familyMatchesSession, requireSession } from "@/lib/require-session";

export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const status = request.nextUrl.searchParams.get("status");

  const supabase = createAdminClient();

  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  // The account must belong to the caller's family. RLS is off, so this
  // check is the boundary — see lib/family-scope.
  const familyId = familyIdFrom(request);
  if (!familyId) {
    return NextResponse.json({ error: "family_id required" }, { status: 400 });
  }

  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }

  if (!(await accountInFamily(supabase, id, familyId))) {
    // Same answer as "doesn't exist", so ids can't be probed.
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  let q = supabase
    .from("pocket_money_withdrawal_requests")
    .select("*")
    .eq("account_id", id);
  // Not checked against the three statuses: an unknown one matches no row
  // and the list comes back empty, as it always has.
  if (status) q = q.eq("status", status as WithdrawalStatus);
  const { data, error } = await q.order("created_at", { ascending: false });

  if (error) {
    await logApiError("pocket-money/accounts/[id]/withdrawal-requests GET", error);
    return apiError("could not load the withdrawal requests", "internal_error");
  }
  return NextResponse.json({ requests: data ?? [] });
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: accountId } = await params;
  const body = (await request.json()) as Partial<PocketMoneyWithdrawalRequestInsert> & { family_id?: string };

  const amountCents = body.amount_cents;
  if (typeof amountCents !== "number" || !Number.isInteger(amountCents) || amountCents <= 0) {
    return NextResponse.json(
      { error: "positive integer amount_cents required" },
      { status: 400 },
    );
  }

  const supabase = createAdminClient();

  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;

  // The account must belong to the caller's family. RLS is off, so this
  // check is the boundary — see lib/family-scope.
  const familyId = familyIdFrom(request, body);
  if (!familyId) {
    return NextResponse.json({ error: "family_id required" }, { status: 400 });
  }

  if (!familyMatchesSession(auth.session, familyId)) {
    return NextResponse.json({ error: "not authenticated" }, { status: 401 });
  }

  if (!(await accountInFamily(supabase, accountId, familyId))) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  // A request can only be for one of this account's own goals: approving it
  // marks that goal bought, and the booking refuses any other goal.
  if (body.related_goal_id) {
    const { data: goal, error: goalErr } = await supabase
      .from("pocket_money_goals")
      .select("id")
      .eq("id", body.related_goal_id)
      .eq("account_id", accountId)
      .is("deleted_at", null)
      .maybeSingle();
    if (goalErr || !goal) {
      return NextResponse.json({ error: "related_goal_id is not a goal of this account" }, { status: 400 });
    }
  }

  const { data, error } = await supabase
    .from("pocket_money_withdrawal_requests")
    .insert({
      account_id: accountId,
      amount_cents: amountCents,
      reason: body.reason ?? "",
      related_goal_id: body.related_goal_id ?? null,
    })
    .select()
    .single();

  if (error) {
    await logApiError("pocket-money/accounts/[id]/withdrawal-requests POST", error);
    return apiError("could not save the withdrawal request", "internal_error");
  }
  return NextResponse.json({ request: data }, { status: 201 });
}
