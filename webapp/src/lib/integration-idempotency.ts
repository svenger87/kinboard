/**
 * Idempotency for Integration API writes.
 *
 * Home Assistant automations retry. A flaky link, a restart mid-request, a
 * `retry` in a script — and "add milk" runs twice. The household finds milk on
 * the list twice and has no way to know why.
 *
 * The rules are pure functions here so they can be tested exhaustively; the
 * storage is three small queries.
 */

import { createHash } from "node:crypto";
import { createAdminClient } from "@/lib/db/server";
import { asJson } from "@/lib/db/json";

/**
 * Bounded, because the key is stored and echoed. Long enough for a UUID (36)
 * or a namespaced key from an automation, short enough that it cannot be used
 * as a place to stash data.
 */
export const MIN_KEY_LENGTH = 8;
export const MAX_KEY_LENGTH = 255;

export type KeyRejection = "missing" | "too_short" | "too_long" | "bad_characters";

/**
 * Validate a client-supplied Idempotency-Key.
 *
 * Required, not optional. Making it optional would mean the safe path is the
 * one a client has to opt into, and the client that forgets is exactly the one
 * whose retries cause duplicates. RFC-001 §3 says "required on every write";
 * this is where that is enforced.
 */
export function validateIdempotencyKey(
  raw: string | null | undefined,
): { ok: true; key: string } | { ok: false; reason: KeyRejection } {
  if (raw === null || raw === undefined || raw.trim() === "") {
    return { ok: false, reason: "missing" };
  }
  const key = raw.trim();
  if (key.length < MIN_KEY_LENGTH) return { ok: false, reason: "too_short" };
  if (key.length > MAX_KEY_LENGTH) return { ok: false, reason: "too_long" };
  // Same conservative charset as the correlation id, for the same reason: this
  // value reaches log lines and a database column.
  if (!/^[A-Za-z0-9._:-]+$/.test(key)) return { ok: false, reason: "bad_characters" };
  return { ok: true, key };
}

/**
 * Fingerprint a request body.
 *
 * Key order must not matter — `{a:1,b:2}` and `{b:2,a:1}` are the same request,
 * and a client library is free to serialise either way. So the object is
 * canonicalised before hashing rather than `JSON.stringify`d directly.
 */
export function fingerprintRequest(service: string, body: unknown): string {
  return createHash("sha256").update(`${service}\u0000${canonicalise(body)}`).digest("hex");
}

function canonicalise(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalise).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalise(v)}`).join(",")}}`;
}

export interface StoredResult {
  status: number;
  response: Record<string, unknown>;
  request_hash: string;
}

/** Look for a previous result for this family and key. */
export async function findStoredResult(
  familyId: string,
  key: string,
): Promise<StoredResult | null> {
  const supabase = createAdminClient();

  const { data, error } = await supabase
    .from("integration_idempotency")
    .select("status, response, request_hash")
    .eq("family_id", familyId)
    .eq("idempotency_key", key)
    .maybeSingle();

  if (error || !data) return null;
  return data as StoredResult;
}

/**
 * Remember a result.
 *
 * Conflicts are ignored: two concurrent retries can both reach here, and the
 * loser storing nothing is correct — the stored response is already the right
 * one, since both did the same work with the same key.
 */
export async function storeResult(params: {
  familyId: string;
  key: string;
  service: string;
  requestHash: string;
  status: number;
  response: Record<string, unknown>;
}): Promise<void> {
  try {
    const supabase = createAdminClient();

    await supabase.from("integration_idempotency").insert({
      family_id: params.familyId,
      idempotency_key: params.key,
      service: params.service,
      request_hash: params.requestHash,
      status: params.status,
      response: asJson(params.response),
    });
  } catch {
    // A failure to remember means at worst the work happens twice on a retry —
    // which is the behaviour without this table at all. It must never fail the
    // write that already succeeded.
  }
}

// ── reserving a key before the work ─────────────────────────────────────────

/**
 * `status` of a reservation: a key taken by a request still running, or one
 * whose outcome was never written down. No HTTP answer has status 0.
 */
export const IN_PROGRESS = 0;

export interface IdempotencyStore {
  /**
   * Take the key with one INSERT, which the table's primary key (family_id,
   * idempotency_key) lets only one request win. "taken": someone has it —
   * a stored result, or a reservation (status 0). Throws when the database
   * cannot be asked.
   */
  reserve: (row: { familyId: string; key: string; service: string; requestHash: string }) =>
    Promise<{ kind: "reserved" } | { kind: "taken"; stored: StoredResult }>;
  /** Write the result over this request's reservation. Throws when it cannot. */
  complete: (row: { familyId: string; key: string; status: number; response: Record<string, unknown> }) => Promise<void>;
  /** Give the key back, for a result that may be retried. Throws when it cannot. */
  release: (row: { familyId: string; key: string }) => Promise<void>;
}

export const liveIdempotencyStore: IdempotencyStore = {
  async reserve({ familyId, key, service, requestHash }) {
    const db = createAdminClient();
    const { error } = await db.from("integration_idempotency").insert({
      family_id: familyId, idempotency_key: key, service, request_hash: requestHash,
      status: IN_PROGRESS, response: { in_progress: true },
    });
    if (!error) return { kind: "reserved" };
    if (error.code !== "23505") throw new Error(`Failed to reserve the Idempotency-Key: ${error.message}`);
    const { data, error: readError } = await db
      .from("integration_idempotency")
      .select("status, response, request_hash")
      .eq("family_id", familyId)
      .eq("idempotency_key", key)
      .maybeSingle();
    if (readError) throw new Error(`Failed to read the Idempotency-Key: ${readError.message}`);
    // Gone between the two statements (purged): still not ours to run with.
    return { kind: "taken", stored: (data as StoredResult | null) ?? { status: IN_PROGRESS, response: {}, request_hash: requestHash } };
  },
  async complete({ familyId, key, status, response }) {
    const { data, error } = await createAdminClient()
      .from("integration_idempotency")
      .update({ status, response: asJson(response) })
      .eq("family_id", familyId)
      .eq("idempotency_key", key)
      .eq("status", IN_PROGRESS)
      .select("idempotency_key");
    if (error) throw new Error(`Failed to store the result: ${error.message}`);
    if ((data ?? []).length === 0) throw new Error("The reservation was gone");
  },
  async release({ familyId, key }) {
    const { error } = await createAdminClient()
      .from("integration_idempotency")
      .delete()
      .eq("family_id", familyId)
      .eq("idempotency_key", key)
      .eq("status", IN_PROGRESS);
    if (error) throw new Error(`Failed to release the Idempotency-Key: ${error.message}`);
  },
};

export interface IdempotentResult {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

/**
 * Run `run` at most once per (family, Idempotency-Key) — for the routes whose
 * work may happen at once without a person: a trusted assistant's lock, booking
 * or reward decision (lib/home/action-requests.ts, submitActionRequest).
 *
 * `findStoredResult` → work → `storeResult` cannot promise that: two requests
 * with one key can both find nothing and both do the work, and a result that
 * fails to store lets the next retry do it again. Here the key is taken
 * first, with one INSERT the primary key decides:
 *
 * - won: the work runs. A result `remember` keeps is written over the
 *   reservation; any other (a refusal, after which nothing ran) gives the key
 *   back, so a corrected retry may use it, as before. Writing either down
 *   failing is logged and leaves the key taken: a retry is answered 409, never
 *   run again.
 * - a throw: the work calls `markExecuting` right before its first side
 *   effect (`markBefore` wraps those dependencies). A throw before it —
 *   a lookup, a check that hit a database error — ran nothing, so the key is
 *   given back and a retry works. A throw after it leaves the key taken: its
 *   outcome is unknown.
 * - lost to a stored result: replayed (`idempotent-replay`), or 409 when the
 *   key came with different arguments.
 * - lost to a reservation: 409 `in_progress`, nothing run, with Retry-After.
 *
 * A reservation that was never completed is purged with the rest after a day.
 */
export async function withIdempotency(
  params: {
    familyId: string; key: string; service: string; requestHash: string;
    remember: (result: IdempotentResult) => boolean;
  },
  run: (markExecuting: () => void) => Promise<IdempotentResult>,
  store: IdempotencyStore = liveIdempotencyStore,
): Promise<IdempotentResult> {
  const { familyId, key, service, requestHash } = params;
  const taken = await store.reserve({ familyId, key, service, requestHash });
  if (taken.kind === "taken") {
    const stored = taken.stored;
    if (stored.request_hash !== requestHash) {
      return { status: 409, body: { error: "Idempotency-Key reused with different arguments", code: "conflict" } };
    }
    if (stored.status === IN_PROGRESS) {
      return {
        status: 409,
        body: {
          error: "A request with this Idempotency-Key is still running, or its outcome was not recorded. It was not run again. Check get_action_status, or use a new key.",
          code: "conflict", reason: "in_progress",
        },
        headers: { "retry-after": "2" },
      };
    }
    return { status: stored.status, body: stored.response, headers: { "idempotent-replay": "true" } };
  }

  // Ours. A throw after the work started leaves the key taken: whatever ran
  // does not run twice. A throw before it gives the key back.
  let executing = false;
  let result: IdempotentResult;
  try {
    result = await run(() => { executing = true; });
  } catch (err) {
    if (executing) {
      console.error(`[idempotency] ${service} failed after it started; the key stays reserved, so a retry with it will not run again`);
    } else {
      try {
        await store.release({ familyId, key });
      } catch (releaseErr) {
        console.error(`[idempotency] could not release the key for ${service}; a retry with it is refused:`, releaseErr instanceof Error ? releaseErr.message : "error");
      }
    }
    throw err;
  }
  if (params.remember(result)) {
    try {
      await store.complete({ familyId, key, status: result.status, response: result.body });
    } catch (err) {
      console.error(
        `[idempotency] could not store the result for ${service} (HTTP ${result.status}); the key stays reserved, so a retry with it will not run again:`,
        err instanceof Error ? err.message : "error",
      );
    }
  } else {
    try {
      await store.release({ familyId, key });
    } catch (err) {
      console.error(`[idempotency] could not release the key for ${service}; a retry with it is refused:`, err instanceof Error ? err.message : "error");
    }
  }
  return result;
}

/**
 * What the routes that ask for a person remember: a 202 (the request is
 * stored) and every answer about a request that exists (`request_id`) — a
 * trusted assistant's request has already run, and a retry must replay that
 * answer, never run it again. Refusals are not remembered: nothing ran, and a
 * corrected retry may use the key.
 */
export const rememberStoredRequest = (result: IdempotentResult): boolean =>
  result.status === 202 || typeof result.body.request_id === "string";

/**
 * The home route remembers, besides `rememberStoredRequest`: a 200 (it ran)
 * and a 502 — Home Assistant was called and did not confirm, so it may or
 * may not have happened; a retry with the key replays that answer rather
 * than sending the call a second time. A 503 (not connected: nothing was
 * sent) gives the key back.
 */
export const rememberHomeAction = (result: IdempotentResult): boolean =>
  result.status === 200 || result.status === 502 || rememberStoredRequest(result);

/**
 * `deps` with each named function calling `mark` before it runs — the
 * execution boundary for `withIdempotency`: the first of them to be called
 * is the work's first side effect.
 */
export function markBefore<T extends object>(deps: T, names: readonly (keyof T)[], mark: () => void): T {
  const out = { ...deps };
  for (const name of names) {
    const fn = deps[name];
    if (typeof fn !== "function") continue;
    (out as Record<keyof T, unknown>)[name] = (...args: unknown[]) => {
      mark();
      return (fn as (...a: unknown[]) => unknown)(...args);
    };
  }
  return out;
}
