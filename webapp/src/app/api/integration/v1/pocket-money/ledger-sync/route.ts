import { NextRequest, NextResponse } from "next/server";
import { withIntegrationAuth } from "@/lib/integration-route";
import { destructiveLimitResponse } from "@/lib/integration-limits";
import { logApiError } from "@/lib/api-error";
import { familyTimeZone } from "@/lib/family-time";
import { liveLedgerSyncDeps, reconcileLedgerPocketMoney } from "@/lib/integration-pocket-money-sync";

export const dynamic = "force-dynamic";

/**
 * POST /api/integration/v1/pocket-money/ledger-sync
 * `{ accounts: [{ account_id, entries: [{ entry_id, amount_cents, note,
 * entry_date, auto }] }], dry_run?, allow_mass_delete? }`
 *
 * An outside ledger's full state for the accounts it names, reconciled
 * onto the entries this sync owns — the ones it booked or adopted on a
 * strict match. Nothing else on the account is touched, and the balance
 * moves only through the booking functions
 * (lib/integration-pocket-money-sync.ts, migration 107).
 *
 * `pocket_money:manage`: direct booking with no parent confirming it, so
 * only a token made by hand in Settings → Integrations; an assistant's
 * token never carries it (lib/integration-auth.ts).
 *
 * No Idempotency-Key: the push asserts a state, so a repeat changes
 * nothing and answers with zero counts.
 *
 * 200 with the counts and balances; 400 for a body or account that is not
 * this family's; 409 when the mass-removal guard or the balance refuses —
 * in every refusal nothing was changed.
 */
export async function POST(request: NextRequest) {
  return withIntegrationAuth(request, "pocket_money:manage", async (context) => {
    const limited = destructiveLimitResponse(context);
    if (limited) return limited;
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      body = null;
    }
    try {
      const result = await reconcileLedgerPocketMoney(
        { familyId: context.familyId, tokenId: context.tokenId, tokenName: context.name, body },
        liveLedgerSyncDeps((familyId) => familyTimeZone(familyId)),
      );
      return NextResponse.json(result.body, { status: result.status });
    } catch (err) {
      await logApiError("integration/pocket-money/ledger-sync", err);
      return NextResponse.json({ error: "Could not reconcile pocket money; nothing was changed", code: "internal_error" }, { status: 500 });
    }
  });
}
