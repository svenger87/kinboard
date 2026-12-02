import { NextRequest, NextResponse } from "next/server";
import { withIntegrationAuth } from "@/lib/integration-route";
import { logApiError } from "@/lib/api-error";
import {
  findStoredResult, fingerprintRequest, storeResult, validateIdempotencyKey,
} from "@/lib/integration-idempotency";
import {
  createPocketMoneyTransaction, listPocketMoneyTransactions, livePocketMoneyTransactionDeps,
} from "@/lib/integration-pocket-money-transactions";

export const dynamic = "force-dynamic";

/**
 * GET /api/integration/v1/pocket-money/transactions
 *
 * The children's pocket-money entries, newest first — dated, with their
 * notes — for `family:read` or the dedicated `pocket_money:read`, as on
 * `GET /pocket-money`. `person_id`, `from` and `to` (entry dates) filter;
 * `limit` and `offset` page. lib/integration-pocket-money-transactions.ts
 * has the shaping.
 */
export async function GET(request: NextRequest) {
  return withIntegrationAuth(request, ["family:read", "pocket_money:read"], async (context) => {
    const params = request.nextUrl.searchParams;
    try {
      const result = await listPocketMoneyTransactions(
        {
          familyId: context.familyId,
          personId: params.get("person_id") ?? undefined,
          from: params.get("from") ?? undefined,
          to: params.get("to") ?? undefined,
          limit: params.get("limit") ?? undefined,
          offset: params.get("offset") ?? undefined,
        },
        livePocketMoneyTransactionDeps,
      );
      return NextResponse.json(result.body, { status: result.status });
    } catch (err) {
      await logApiError("integration/pocket-money/transactions/list", err);
      return NextResponse.json({ error: "Could not read pocket-money transactions", code: "internal_error" }, { status: 500 });
    }
  });
}

/**
 * POST /api/integration/v1/pocket-money/transactions
 * `{ person_id, amount, type: deposit|withdrawal, note?, entry_date? }`
 *
 * Books one entry directly, on the day it belongs to — the trusted-token
 * write path beside the booking requests (POST /pocket-money/bookings),
 * which book nothing until a family member allows them with the settings
 * PIN. A token the family minted with `pocket_money:write` is already
 * trusted, so its entries land at once, dated as given; `entry_date` may
 * be in the past (an outside ledger catching up), and without one the
 * entry is dated today. lib/integration-pocket-money-transactions.ts has
 * the checks and the booking.
 *
 * Idempotency as in `calendar/events` POST: the key is required, a replay
 * answers the same entry, and only a 201 is remembered — a refusal may be
 * retried with the same key once corrected.
 */
export async function POST(request: NextRequest) {
  return withIntegrationAuth(request, "pocket_money:write", async (context) => {
    const key = validateIdempotencyKey(request.headers.get("idempotency-key"));
    if (!key.ok) {
      return NextResponse.json({ error: "An Idempotency-Key is required", code: "invalid_request" }, { status: 400 });
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      body = null;
    }

    try {
      const hash = fingerprintRequest("pocket-money/transactions", body);
      const previous = await findStoredResult(context.familyId, key.key);
      if (previous) {
        if (previous.request_hash !== hash) {
          return NextResponse.json({ error: "Idempotency-Key reused with different arguments", code: "conflict" }, { status: 409 });
        }
        return NextResponse.json(previous.response, { status: previous.status, headers: { "idempotent-replay": "true" } });
      }

      const result = await createPocketMoneyTransaction(
        { familyId: context.familyId, body },
        livePocketMoneyTransactionDeps,
      );
      if (result.status === 201) {
        await storeResult({
          familyId: context.familyId, key: key.key, service: "pocket-money/transactions",
          requestHash: hash, status: 201, response: result.body,
        });
      }
      return NextResponse.json(result.body, { status: result.status });
    } catch (err) {
      await logApiError("integration/pocket-money/transactions/create", err);
      return NextResponse.json({ error: "Could not book the entry", code: "internal_error" }, { status: 500 });
    }
  });
}
