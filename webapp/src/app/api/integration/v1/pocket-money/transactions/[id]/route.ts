import { NextRequest, NextResponse } from "next/server";
import { withIntegrationAuth } from "@/lib/integration-route";
import { destructiveLimitResponse } from "@/lib/integration-limits";
import { logApiError } from "@/lib/api-error";
import {
  deletePocketMoneyTransaction, livePocketMoneyTransactionDeps,
} from "@/lib/integration-pocket-money-transactions";

export const dynamic = "force-dynamic";

/**
 * DELETE /api/integration/v1/pocket-money/transactions/{id}
 *
 * Reverses one entry a parent could have booked by hand (a deposit or a
 * withdrawal, not a goal's or an approved request's; never interest, the
 * allowance or an adjustment, and not one a ledger sync owns): the row
 * goes and the balance (and lifetime savings, by what the entry added)
 * moves back by exactly its amount, in one SQL call, never below zero.
 * `pocket_money:manage`, as for booking one directly. An id that is not a
 * transaction of the token's family is a 404: existence never leaks across
 * families. lib/integration-pocket-money-transactions.ts has the reversal.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return withIntegrationAuth(request, "pocket_money:manage", async (context) => {
    const limited = destructiveLimitResponse(context);
    if (limited) return limited;
    try {
      const result = await deletePocketMoneyTransaction(
        { familyId: context.familyId, txId: id },
        livePocketMoneyTransactionDeps,
      );
      return NextResponse.json(result.body, { status: result.status });
    } catch (err) {
      await logApiError("integration/pocket-money/transactions/delete", err);
      return NextResponse.json({ error: "Could not remove the entry", code: "internal_error" }, { status: 500 });
    }
  });
}
