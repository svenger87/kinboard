import { NextRequest } from "next/server";

/**
 * A small in-memory rate limiter.
 *
 * Best-effort and process-local: it resets on deploy and does not coordinate
 * across replicas. Tiedenwerk runs a single webapp container (see
 * docker-compose.yml), so that is enough to blunt brute force and stop cheap
 * resource exhaustion — it is deliberately not a distributed limiter, which
 * would need Redis and a topology this project does not have.
 *
 * The PIN endpoint had its own copy of this pattern; the join and create
 * endpoints needed the same thing, so it lives here now.
 */

interface Bucket {
  hits: number[];
  windowMs: number;
}

const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 4096;

/**
 * Register a hit against `key` and report whether it is now over `limit`
 * within the trailing `windowMs`. Old hits are pruned as they are counted, so
 * quiet keys are also pruned when the map reaches its size cap.
 */
export function hitLimit(key: string, limit: number, windowMs: number): { limited: boolean; retryAfterMs: number } {
  const now = nowMs();
  // Spoofed forwarded addresses can create a new key per request. Prune idle
  // keys, and if the map is still full refuse the new key rather than evict a
  // live one: evicting would reset the count of a bucket still in its window
  // (an integration token's destructive limit, say), which is a bypass.
  if (!buckets.has(key) && buckets.size >= MAX_BUCKETS) {
    sweepIdle(windowMs);
    if (buckets.size >= MAX_BUCKETS) return { limited: true, retryAfterMs: windowMs };
  }
  const bucket = buckets.get(key) ?? { hits: [], windowMs };
  bucket.windowMs = windowMs;
  bucket.hits = bucket.hits.filter((t) => now - t < windowMs);

  if (bucket.hits.length >= limit) {
    buckets.set(key, bucket);
    // How long until the oldest hit falls out of the window.
    const retryAfterMs = windowMs - (now - bucket.hits[0]);
    return { limited: true, retryAfterMs: Math.max(0, retryAfterMs) };
  }

  bucket.hits.push(now);
  buckets.set(key, bucket);
  return { limited: false, retryAfterMs: 0 };
}

/**
 * The client's address, as seen through the proxy in front of the webapp.
 *
 * x-forwarded-for is a client-controlled header, so the *first* entry is the
 * one to trust least, but it is the standard one to read. It is a rate-limit
 * key, not an authorization decision: the worst a forged value does is let
 * one attacker spread their attempts across many keys, which is why the
 * endpoints that use this also cap the expensive side effect (a device row)
 * on a value they control.
 *
 * Until 1.15 an install with Kong as its front door (KINBOARD_ENTRY=kong)
 * read X-Real-IP first, because Kong overwrote it with the address it had
 * resolved. Kong is gone and the webapp is published directly, where anyone
 * can send X-Real-IP, so it is only the last resort it always was elsewhere.
 */
export function clientIp(request: NextRequest): string {
  const forwarded = request.headers.get("x-forwarded-for");
  const value = forwarded?.split(",")[0].trim() || request.headers.get("x-real-ip") || "unknown";
  return value.slice(0, 128);
}

/** Drop keys with no hits inside `windowMs`, so an attacker cycling keys can't grow the map forever. */
export function sweepIdle(windowMs: number): void {
  const now = nowMs();
  for (const [key, bucket] of buckets) {
    if (bucket.hits.every((t) => now - t >= Math.max(windowMs, bucket.windowMs))) buckets.delete(key);
  }
}

// Date.now() is fine in a request handler; only workflow scripts forbid it.
function nowMs(): number {
  return Date.now();
}

/**
 * How many join, family-create and device-recognise attempts one client may
 * make per minute.
 * `limit` is the production value; `SESSION_RATE_LIMIT_PER_MINUTE` raises it
 * for an install that needs more, which in practice is CI: the end-to-end
 * suite joins dozens of test devices from one IP and kept tripping the
 * production cap (429s in the WebKit runs). Anything that isn't a whole number
 * from 1 to 10000 is ignored and the production value stays.
 */
export function sessionAttemptLimit(limit: number): number {
  const raw = process.env.SESSION_RATE_LIMIT_PER_MINUTE;
  if (!raw || !/^\d+$/.test(raw)) return limit;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 10_000 ? Math.max(n, limit) : limit;
}
