/**
 * The RFC-001 `add_pocket_money` service (POST /services/add_pocket_money).
 *
 * Money, so it follows the app's own deposit path rather than inventing a
 * second one: insert a transaction AND move the balance, and bump
 * lifetime_saved_cents only for genuine earnings, because that field drives
 * the child's avatar tier. A service that only wrote the transaction would
 * leave the balance stale and the avatar wrong, and nothing would complain.
 *
 * Not for assistants (RFC-012 §3): every booking an assistant asks for
 * waits for a family member's PIN, at POST /pocket-money/bookings. This
 * service books at once, so it needs `pocket_money:manage` (the services
 * route), a scope an OAuth-issued token never carries; and should one get
 * this far anyway, it is refused here before anything is read.
 *
 * Booked like a direct entry (POST /pocket-money/transactions): the amount
 * through amountToCents with the same ceiling, the person through
 * lookupChild, and the Idempotency-Key reserved before anything runs (the
 * services route, withIdempotency), so two retries racing each other book
 * once.
 *
 * The family's client comes in as a parameter so the spec can hand it a fake
 * and count the bookings — `e2e/integration-pocket-money.spec.ts` holds that
 * an assistant's token books nothing here.
 */

import { createAdminClient } from "@/lib/db/server";
import { amountToCents, bookPocketMoney, type RpcClient } from "@/lib/pocket-money/booking";
import { lookupChild } from "@/lib/pocket-money/children";

/**
 * The most one call books, either way, in cents: the same ceiling as a
 * direct entry (POST /pocket-money/transactions), and well inside the
 * database's integer.
 */
export const SERVICE_MAX_AMOUNT_CENTS = 99_999_999;

export interface ServiceResult {
  status: number;
  response: Record<string, unknown>;
}

/** Trim, reject empty, and bound — free text reaching a database column. */
function text(value: unknown, max = 500): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  if (t.length === 0 || t.length > max) return null;
  return t;
}

export async function addPocketMoneyService(
  { familyId, body, assistant }: { familyId: string; body: Record<string, unknown>; assistant: boolean },
  client?: unknown,
  /** Called right before the booking is sent (withIdempotency): from then on a throw keeps the key. */
  markExecuting: () => void = () => {},
): Promise<ServiceResult> {
  if (assistant) {
    return {
      status: 403,
      response: {
        error: "Assistants book pocket money with POST /pocket-money/bookings (book_pocket_money), which a family member confirms with the settings PIN. Nothing was booked.",
        code: "forbidden",
      },
    };
  }
  // Only now, after the refusal: an assistant's call never touches the database.
  const db = (client ?? createAdminClient()) as any;
  // RFC-001 §5.2 names the arguments `person_id, amount, reason`, and that
  // is what the Home Assistant component sends. This service first shipped
  // reading `person` (a name) and `note`, so every call from Home Assistant
  // was a 400. The RFC names come first; the old ones stay accepted for
  // anything already written against them.
  const personId = text(body.person_id, 100);
  const personName = personId ? null : text(body.person, 200);
  const amount = typeof body.amount === "number" ? body.amount : null;
  const required = {
    status: 400,
    response: {
      error: "`person_id` (or `person`, a name) and a non-zero `amount` are required",
      code: "invalid_request",
    },
  };
  if ((!personId && !personName) || amount === null || !Number.isFinite(amount) || amount === 0) {
    return required;
  }
  // Currency units in, cents stored. An automation saying `amount: 2.50`
  // means €2.50; making callers send 250 would guarantee somebody one day
  // credits a child two hundred and fifty euros. Converted from the number's
  // decimal text (amountToCents), never by multiplying the float, and bounded:
  // 1.005 is refused rather than booked as 1.00, and an amount past the
  // ceiling is a 400 rather than a database error.
  const cents = amountToCents(Math.abs(amount), SERVICE_MAX_AMOUNT_CENTS);
  if (cents === null) {
    return {
      status: 400,
      response: {
        error: `\`amount\` must be from 0.01 to ${SERVICE_MAX_AMOUNT_CENTS / 100} either way, in the account's currency, with at most two decimals`,
        code: "invalid_request",
      },
    };
  }
  const signed = amount < 0 ? -cents : cents;

  // A name is looked up among this family's living people first. A failed
  // read is an error, never "no such person".
  let id = personId;
  if (!id) {
    const { data: people, error } = await db
      .from("people")
      .select("id, name")
      .eq("family_id", familyId)
      .is("deleted_at", null);
    if (error) throw new Error(`Failed to read the people: ${error.message}`);
    const match = ((people ?? []) as { id: string; name: string }[])
      .find((candidate) => candidate.name.toLowerCase() === personName!.toLowerCase());
    if (!match) {
      return { status: 404, response: { error: `No person called ${personName}`, code: "not_found" } };
    }
    id = match.id;
  }

  // The same check as every other booking (lib/pocket-money/children.ts):
  // a person of this family, not in the recycle bin, a child, with an
  // account. Throws when the database cannot be read.
  const child = await lookupChild(familyId, id, db);
  if (child.status === "no_person") {
    return {
      status: 404,
      response: { error: personId ? `No person with id ${personId}` : `No person called ${personName}`, code: "not_found" },
    };
  }
  if (child.status === "not_a_child") {
    return {
      status: 400,
      response: { error: `${child.name} is not marked as a child; pocket money is only for children`, code: "invalid_request" },
    };
  }
  if (child.status === "no_account") {
    return { status: 404, response: { error: `${child.name} has no pocket money account`, code: "not_found" } };
  }

  // The shared booking (lib/pocket-money/booking.ts): the balance moves
  // with one conditional UPDATE, so a concurrent withdrawal cannot take
  // it below zero, and the transaction row is written with it or not at all.
  markExecuting();
  const booked = await bookPocketMoney(db as RpcClient, {
    familyId,
    accountId: child.account.id,
    amountCents: signed,
    type: signed > 0 ? "manual_deposit" : "withdrawal",
    note: text(body.reason, 200) ?? text(body.note, 200) ?? "Home Assistant",
  });
  if (!booked.ok) {
    if (booked.error === "insufficient_funds") {
      return { status: 400, response: { error: "insufficient_funds", code: "invalid_request" } };
    }
    if (booked.error === "not_found") {
      return {
        status: 404,
        response: { error: `${child.name} has no pocket money account`, code: "not_found" },
      };
    }
    // Sent, and no clear answer back: the database may have booked it and
    // the answer got lost. A throw here keeps the Idempotency-Key reserved
    // (withIdempotency), so a retry with it is answered rather than booked
    // a second time; the services route answers this 500.
    throw new Error(`The booking's outcome is not known: ${booked.message ?? "no answer"}`);
  }

  return {
    status: 201,
    response: { person_id: id, person: child.name, amount, balance: booked.balanceCents / 100 },
  };
}
