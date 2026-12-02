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
 * Removes one entry and gives its money back — the balance (and lifetime
 * savings, by what the entry added to them) moves by exactly the entry's
 * amount. `pocket_money:write`, as for booking one. An id that is not a
 * transaction of the token's family is a 404: existence never leaks across
 * families. lib/integration-pocket-money-transactions.ts has the reversal.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return withIntegrationAuth(request, "pocket_money:write", async (context) => {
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
