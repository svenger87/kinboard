export interface TtlCacheBytes<V> {
  /** The most the stored values may weigh together, as `sizeOf` counts them. */
  maxBytes: number;
  sizeOf: (value: V) => number;
}

/**
 * A small in-process cache with a fixed number of entries (and, optionally,
 * a cap on the bytes they hold together) and an expiry per entry.
 *
 * A plain Map used as a cache grows with every distinct key and never lets
 * go: each new URL reader mode opened stayed in memory for the life of the
 * process, expired or not. This one drops expired entries whenever it stores
 * one, and when it is still full (by count or by bytes) it evicts the oldest
 * stored entries, so its size is bounded whatever is asked of it.
 */
export class TtlCache<V> {
  private readonly entries = new Map<string, { value: V; expiresAt: number; bytes: number }>();
  private totalBytes = 0;
  private readonly now: () => number;
  private readonly bytes?: TtlCacheBytes<V>;

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number,
    options: { now?: () => number } & Partial<TtlCacheBytes<V>> = {},
  ) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new RangeError("maxEntries must be a positive integer");
    this.now = options.now ?? Date.now;
    if (options.maxBytes !== undefined || options.sizeOf) {
      if (!options.sizeOf || !Number.isFinite(options.maxBytes) || (options.maxBytes ?? 0) < 1) {
        throw new RangeError("maxBytes must be a positive number, with sizeOf");
      }
      this.bytes = { maxBytes: options.maxBytes!, sizeOf: options.sizeOf };
    }
  }

  get size(): number {
    return this.entries.size;
  }

  /** What the stored values weigh together (0 without a byte limit). */
  get byteSize(): number {
    return this.totalBytes;
  }

  private drop(key: string): void {
    const e = this.entries.get(key);
    if (!e) return;
    this.totalBytes -= e.bytes;
    this.entries.delete(key);
  }

  /** The value, or undefined when it is absent or has expired (an expired one is dropped). */
  get(key: string): V | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= this.now()) {
      this.drop(key);
      return undefined;
    }
    return hit.value;
  }

  set(key: string, value: V): void {
    const now = this.now();
    const bytes = this.bytes ? this.bytes.sizeOf(value) : 0;
    // Re-inserting moves the key to the newest position.
    this.drop(key);
    // A value heavier than the whole cache is not kept at all.
    if (this.bytes && bytes > this.bytes.maxBytes) return;
    for (const [k, e] of this.entries) if (e.expiresAt <= now) this.drop(k);
    // Map iteration is insertion order: the first key is the oldest.
    while (
      this.entries.size >= this.maxEntries ||
      (this.bytes && this.entries.size > 0 && this.totalBytes + bytes > this.bytes.maxBytes)
    ) {
      this.drop(this.entries.keys().next().value as string);
    }
    this.entries.set(key, { value, expiresAt: now + this.ttlMs, bytes });
    this.totalBytes += bytes;
  }
}
