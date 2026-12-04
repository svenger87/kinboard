/**
 * The screensaver's photo bookkeeping, kept out of React so it can be tested
 * without a browser: which photo comes next, and the decoded blobs waiting
 * to be shown.
 *
 * Both are keyed by the photo's id, never by its position in the list. The
 * list is refetched (Unsplash hourly, Immich every ten minutes with a new
 * random set, iCloud every half hour), and a position means a different
 * photo after every refetch: a cache keyed by index handed the next photo
 * the previous list's picture, and the information line, read from the new
 * list at the old index, described — and for Unsplash credited and reported
 * as downloaded — a photo that was not on screen. A loaded photo therefore
 * carries the photo it was loaded for, metadata and all.
 */

export interface PhotoLike {
  id: string;
  url: string;
}

/** A photo's picture, decoded and ready to paint, with the photo it shows. */
export interface LoadedPhoto<P extends PhotoLike = PhotoLike> {
  photo: P;
  blobUrl: string;
  /** width / height as measured when decoding; null if unknown. */
  measuredAspect: number | null;
}

/** Fetch and decode one photo. Resolves null when it cannot be shown. */
export type PhotoLoader = (
  url: string,
  signal: AbortSignal,
) => Promise<{ blobUrl: string; aspect: number | null } | null>;

/**
 * Decoded photos by id, each loaded at most once at a time.
 *
 * - Two callers asking for the same photo (the mid-interval preload and the
 *   rotation tick) share one load instead of fetching it twice and orphaning
 *   the first object URL.
 * - A load that finishes after `dispose()` (the screensaver was dismissed
 *   while a 25 MB original was still downloading) revokes its URL instead of
 *   writing it into a cache nobody will ever clear.
 * - An entry is never overwritten without its old URL being revoked.
 */
export class PhotoBlobCache<P extends PhotoLike = PhotoLike> {
  private entries = new Map<string, LoadedPhoto<P>>();
  private inflight = new Map<string, Promise<LoadedPhoto<P> | null>>();
  private controller = new AbortController();
  private disposed = false;

  constructor(
    private readonly load: PhotoLoader,
    private readonly revoke: (blobUrl: string) => void,
  ) {}

  get(id: string): LoadedPhoto<P> | undefined {
    return this.entries.get(id);
  }

  /** Object URLs currently held (for tests and diagnostics). */
  get size(): number {
    return this.entries.size;
  }

  /** The photo decoded and cached; shares a load already under way. */
  ensure(photo: P): Promise<LoadedPhoto<P> | null> {
    if (this.disposed) return Promise.resolve(null);
    const cached = this.entries.get(photo.id);
    if (cached) return Promise.resolve(cached);
    const pending = this.inflight.get(photo.id);
    if (pending) return pending;

    const run = (async () => {
      let result: { blobUrl: string; aspect: number | null } | null = null;
      try {
        result = await this.load(photo.url, this.controller.signal);
      } catch {
        result = null;
      } finally {
        this.inflight.delete(photo.id);
      }
      if (!result) return null;
      if (this.disposed) {
        this.revoke(result.blobUrl);
        return null;
      }
      const previous = this.entries.get(photo.id);
      if (previous && previous.blobUrl !== result.blobUrl) this.revoke(previous.blobUrl);
      const entry: LoadedPhoto<P> = { photo, blobUrl: result.blobUrl, measuredAspect: result.aspect };
      this.entries.set(photo.id, entry);
      return entry;
    })();
    this.inflight.set(photo.id, run);
    return run;
  }

  /** Revoke and forget every entry whose id is not in `keepIds`. */
  retain(keepIds: Iterable<string>): void {
    const keep = new Set(keepIds);
    for (const [id, entry] of this.entries) {
      if (keep.has(id)) continue;
      this.revoke(entry.blobUrl);
      this.entries.delete(id);
    }
  }

  /** Abort loads under way and revoke everything; later loads revoke themselves. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.controller.abort();
    for (const entry of this.entries.values()) this.revoke(entry.blobUrl);
    this.entries.clear();
  }
}

/**
 * The order photos are shown in: a shuffle bag over the ids.
 *
 * Rotation used to pick a random index each time, excluding only the one on
 * screen — sampling with replacement. With the ~45 photos a fetch returns and
 * a 30-second rotation, that means a photo comes back around after roughly
 * ten others, while a few of the fetched photos are never shown at all before
 * the refetch replaces them. A shuffle bag deals the whole set in a random
 * order and only reshuffles once it is exhausted, so every photo is shown
 * before any repeats.
 */
export function shuffledIds(ids: readonly string[], avoidFirst: string | null = null, random = Math.random): string[] {
  const order = [...ids];
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  // Don't open a fresh bag with the photo that's already on screen — that's
  // the one visible repeat a shuffle can still produce, at the seam.
  if (order.length > 1 && order[0] === avoidFirst) {
    [order[0], order[order.length - 1]] = [order[order.length - 1], order[0]];
  }
  return order;
}

export class PhotoRotation {
  private order: string[] = [];
  private cursor = 0;
  private signature = "";

  constructor(private readonly random: () => number = Math.random) {}

  /**
   * Deal a fresh bag when the set of photos changed or the bag ran out.
   * A refetch that returns the same photos in a new order keeps the bag.
   */
  private sync(ids: readonly string[], currentId: string | null): void {
    const signature = [...ids].sort().join("\u0000");
    if (signature !== this.signature || this.cursor >= this.order.length) {
      this.signature = signature;
      this.order = shuffledIds(ids, currentId, this.random);
      this.cursor = 0;
    }
  }

  /** The id `next()` will return, without taking it. */
  peek(ids: readonly string[], currentId: string | null): string | null {
    if (ids.length === 0) return null;
    this.sync(ids, currentId);
    return this.order[this.cursor] ?? null;
  }

  /** Take the next id to show. */
  next(ids: readonly string[], currentId: string | null): string | null {
    const id = this.peek(ids, currentId);
    if (id !== null) this.cursor += 1;
    return id;
  }
}
