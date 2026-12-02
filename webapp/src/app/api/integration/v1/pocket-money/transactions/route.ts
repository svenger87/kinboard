import { NextRequest, NextResponse } from "next/server";
import { withIntegrationAuth } from "@/lib/integration-route";
import { logApiError } from "@/lib/api-error";
import { fingerprintRequest, validateIdempotencyKey, withIdempotency } from "@/lib/integration-idempotency";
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
 * Books one entry directly, on the day it belongs to (2000-01-01 to the
 * family's today; without one, now). `pocket_money:manage`: no parent
 * confirms it, so only a token made by hand in Settings → Integrations;
 * an assistant asks through POST /pocket-money/bookings instead, which a
 * parent allows with the settings PIN. lib/integration-pocket-money-
 * transactions.ts has the checks and the booking.
 *
 * The Idempotency-Key is required and reserved before anything runs
 * (`withIdempotency`): a second request with it while the first runs is
 * 409 `in_progress`, a retry after a 201 replays it, the same key with
 * another body is 409. A refusal gives the key back.
 */
const SERVICE = "pocket-money/transactions";

export async function POST(request: NextRequest) {
  return withIntegrationAuth(request, "pocket_money:manage", async (context) => {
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
      const result = await withIdempotency(
        {
          familyId: context.familyId, key: key.key, service: SERVICE,
          requestHash: fingerprintRequest(SERVICE, body),
          remember: (r) => r.status === 201,
        },
        async (markExecuting) => {
          const out = await createPocketMoneyTransaction(
            { familyId: context.familyId, body },
            livePocketMoneyTransactionDeps,
            markExecuting,
          );
          return { status: out.status, body: out.body };
        },
      );
      return NextResponse.json(result.body, { status: result.status, headers: result.headers });
    } catch (err) {
      await logApiError("integration/pocket-money/transactions/create", err);
      return NextResponse.json({ error: "Could not book the entry. It is booked in one step: either it was booked or not; GET /pocket-money/transactions shows which.", code: "internal_error" }, { status: 500 });
    }
  });
}
