import { isIP } from "node:net";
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

/**
 * Two stores, because there are two kinds of key.
 *
 * **Trusted keys** (`hitLimit`) can only be produced by a caller that is
 * already signed in, or by the server itself: an integration token's id, a
 * family or session id taken from a verified session, a fixed `global:` name.
 * Their number is bounded by what the household has, so a full store means
 * something is badly wrong, and refusing the newcomer is the safe answer:
 * evicting a live bucket would reset a count still in its window (an
 * integration token's destructive limit, say), which is a bypass.
 *
 * **Anonymous keys** (`hitAnonymousLimit`) are built from something any
 * client can vary: its address, a hardware id it sends. Before they had their
 * own store, a few thousand junk requests filled the one shared map and every
 * *new* key was refused from then on, so the first request of a real
 * integration token, or an assistant refreshing its OAuth token, got 429 for
 * as long as the junk stayed in its window (an hour, for client
 * registration). This store never refuses a newcomer: when full it drops
 * entries that are past their window, and failing that the least recently
 * used one. Evicting here gives an attacker nothing new: whoever can mint
 * keys fast enough to churn it can already mint a fresh key per request, and
 * the `global:` caps that bound the expensive work live in the trusted store,
 * out of reach.
 *
 * Both are capped, so memory stays bounded whatever arrives.
 */
export const TRUSTED_CAPACITY = 4096;
export const ANONYMOUS_CAPACITY = 4096;

const trusted = new Map<string, Bucket>();
const anonymous = new Map<string, Bucket>();

type Result = { limited: boolean; retryAfterMs: number };

/**
 * Register a hit against a trusted `key` (see above: an authenticated
 * identity or a fixed name, never an address or a client-supplied value) and
 * report whether it is now over `limit` within the trailing `windowMs`.
 */
export function hitLimit(key: string, limit: number, windowMs: number): Result {
  const now = nowMs();
  if (!trusted.has(key) && trusted.size >= TRUSTED_CAPACITY) {
    sweep(trusted, windowMs, now);
    if (trusted.size >= TRUSTED_CAPACITY) return { limited: true, retryAfterMs: windowMs };
  }
  return count(trusted, key, limit, windowMs, now);
}

/**
 * Register a hit against a key derived from something the client controls
 * (its address, a hardware id) and report whether it is over `limit`.
 * Anonymous traffic is kept here so it can never crowd out a trusted key.
 */
export function hitAnonymousLimit(key: string, limit: number, windowMs: number): Result {
  const now = nowMs();
  if (anonymous.has(key)) {
    // Most recently used last, so the first key in the map is the one to drop.
    const bucket = anonymous.get(key)!;
    anonymous.delete(key);
    anonymous.set(key, bucket);
  } else {
    makeAnonymousRoom(now);
  }
  return count(anonymous, key, limit, windowMs, now);
}

/**
 * Whether an anonymous `key` is already at `limit`, without counting a hit.
 * For limits on failures: the check comes before the work, the hit only
 * after the work failed, so a success never spends anything.
 */
export function peekAnonymousLimit(key: string, limit: number, windowMs: number): Result {
  const bucket = anonymous.get(key);
  if (!bucket) return { limited: false, retryAfterMs: 0 };
  const now = nowMs();
  const live = bucket.hits.filter((t) => now - t < windowMs);
  if (live.length < limit) return { limited: false, retryAfterMs: 0 };
  return { limited: true, retryAfterMs: Math.max(0, windowMs - (now - live[0])) };
}

function makeAnonymousRoom(now: number): void {
  if (anonymous.size < ANONYMOUS_CAPACITY) return;
  // An entry past its window first, wherever it sits: a short-window key used
  // recently can be expired while an older one is still counting. The scan
  // stops at the first one, and a full store of live keys costs one pass.
  for (const [key, bucket] of anonymous) {
    if (bucket.hits.every((t) => now - t >= bucket.windowMs)) {
      anonymous.delete(key);
      return;
    }
  }
  // Then the least recently used.
  const oldest = anonymous.keys().next().value;
  if (oldest !== undefined) anonymous.delete(oldest);
}

function count(store: Map<string, Bucket>, key: string, limit: number, windowMs: number, now: number): Result {
  const bucket = store.get(key) ?? { hits: [], windowMs };
  bucket.windowMs = windowMs;
  bucket.hits = bucket.hits.filter((t) => now - t < windowMs);

  if (bucket.hits.length >= limit) {
    store.set(key, bucket);
    // How long until the oldest hit falls out of the window.
    const retryAfterMs = windowMs - (now - bucket.hits[0]);
    return { limited: true, retryAfterMs: Math.max(0, retryAfterMs) };
  }

  bucket.hits.push(now);
  store.set(key, bucket);
  return { limited: false, retryAfterMs: 0 };
}

function sweep(store: Map<string, Bucket>, windowMs: number, now: number): void {
  for (const [key, bucket] of store) {
    if (bucket.hits.every((t) => now - t >= Math.max(windowMs, bucket.windowMs))) store.delete(key);
  }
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
export function clientIp(request: Pick<NextRequest, "headers"> | Pick<Request, "headers">): string {
  const forwarded = request.headers.get("x-forwarded-for");
  const value = forwarded?.split(",")[0].trim() || request.headers.get("x-real-ip") || "unknown";
  return value.slice(0, 128);
}

/**
 * The client's address when there is a real one, else null: no forwarding
 * header at all (`unknown`), or a value that is not an IP address. A limit
 * keyed on the result must skip a null rather than count it, or every client
 * without a known address would share one bucket and one stranger could fill
 * it for all of them.
 */
export function knownClientIp(request: Parameters<typeof clientIp>[0]): string | null {
  const ip = clientIp(request);
  return isIP(ip) ? ip : null;
}

/** Drop keys with no hits inside `windowMs`, in both stores, so an attacker cycling keys can't grow either. */
export function sweepIdle(windowMs: number): void {
  const now = nowMs();
  sweep(trusted, windowMs, now);
  sweep(anonymous, windowMs, now);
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
