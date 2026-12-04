/**
 * The folder drop's upload queue. RFC-009 §4, M2.
 *
 * One file at a time, through the same /api/photos/upload M1 built. Each file
 * ends in one of four places, and none of them stops the files after it:
 *
 *   done       uploaded.
 *   duplicate  the library already has these exact bytes (or an earlier file
 *              in this same drop had them) — skipped, and said so. When
 *              the photo was in the library without a date or place and
 *              this file supplied them, its reason is "filled".
 *   rejected   the library can't take it (HEIC, too large, not a format it
 *              reads). Retrying would give the same answer, so it isn't
 *              offered.
 *   failed     something went wrong on the way (the network, the server).
 *              Offered for retry, one file or all of them.
 *
 * Kept outside React so it is testable on its own (e2e/photo-upload-queue
 * .spec.ts) and so a run survives the person leaving Settings → Photos and
 * coming back; the component only subscribes to it.
 */
import { checkPhotoUpload } from "@/lib/photo-upload-rules";

export type RejectReason = "empty" | "heic" | "type" | "size" | "undecodable";

export type QueueStatus = "queued" | "uploading" | "done" | "duplicate" | "rejected" | "failed";

export interface QueueItem<F = File> {
  id: number;
  file: F;
  /** Where it was in the dropped folder; what the progress list shows. */
  path: string;
  /** The type it is uploaded as (lib/photo-folder.ts `photoType`). */
  type: string;
  status: QueueStatus;
  /** Why it was rejected (a RejectReason) or failed (the route's error code). */
  reason?: string;
}

/** What the server said about one upload. Anything else is thrown. */
export type UploadOutcome =
  | { kind: "done" }
  | { kind: "duplicate"; filled?: boolean }
  | { kind: "rejected"; reason: RejectReason };

export interface QueueDeps<F> {
  /** SHA-256 of the file's bytes, hex. A throw only skips the pre-check. */
  hash: (file: F) => Promise<string>;
  /**
   * Whether the library already holds this hash, so a folder dropped a
   * second time isn't uploaded a second time just to be refused. A throw
   * means "don't know"; the upload route decides then.
   */
  exists: (hash: string) => Promise<boolean>;
  /** One upload. Throws for a failure worth retrying. */
  upload: (file: F, type: string, hash: string | null) => Promise<UploadOutcome>;
}

export interface QueueSnapshot<F = File> {
  items: QueueItem<F>[];
  /** Files in the drop that weren't photos at all (lib/photo-folder.ts). */
  ignored: number;
  running: boolean;
}

export interface QueueCounts {
  total: number;
  finished: number;
  done: number;
  duplicate: number;
  rejected: number;
  failed: number;
}

export function countQueue(items: QueueItem<unknown>[]): QueueCounts {
  const c: QueueCounts = { total: items.length, finished: 0, done: 0, duplicate: 0, rejected: 0, failed: 0 };
  for (const item of items) {
    if (item.status === "done" || item.status === "duplicate" || item.status === "rejected" || item.status === "failed") {
      c.finished++;
      c[item.status]++;
    }
  }
  return c;
}

const REJECT_REASONS: readonly string[] = ["empty", "heic", "type", "size", "undecodable"];

export function isRejectReason(value: unknown): value is RejectReason {
  return typeof value === "string" && REJECT_REASONS.includes(value);
}

export class PhotoUploadQueue<F extends { size: number } = File> {
  private items: QueueItem<F>[] = [];
  private ignored = 0;
  private running = false;
  private nextId = 1;
  /** Hashes uploaded (or found in the library) during this queue's life. */
  private seen = new Set<string>();
  private listeners = new Set<() => void>();
  private snapshot: QueueSnapshot<F> = { items: [], ignored: 0, running: false };

  constructor(private readonly deps: QueueDeps<F>) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): QueueSnapshot<F> => this.snapshot;

  private emit(): void {
    this.snapshot = { items: this.items.slice(), ignored: this.ignored, running: this.running };
    for (const listener of this.listeners) listener();
  }

  private patch(id: number, change: Partial<QueueItem<F>>): void {
    this.items = this.items.map((item) => (item.id === id ? { ...item, ...change } : item));
    this.emit();
  }

  /** Add files (already filtered to photos) and start if idle. */
  add(files: { file: F; path: string; type: string }[], ignored = 0): Promise<void> {
    for (const f of files) {
      this.items.push({ id: this.nextId++, file: f.file, path: f.path, type: f.type, status: "queued" });
    }
    this.ignored += ignored;
    this.emit();
    return this.drain();
  }

  /** Put one failed file back in the queue. Rejected and finished files stay. */
  retry(id: number): Promise<void> {
    const item = this.items.find((i) => i.id === id);
    if (item?.status !== "failed") return this.drain();
    this.patch(id, { status: "queued", reason: undefined });
    return this.drain();
  }

  retryFailed(): Promise<void> {
    let any = false;
    this.items = this.items.map((item) => {
      if (item.status !== "failed") return item;
      any = true;
      return { ...item, status: "queued", reason: undefined };
    });
    if (any) this.emit();
    return this.drain();
  }

  /** Forget everything finished; what is still queued or failed stays. */
  clearFinished(): void {
    this.items = this.items.filter((i) => i.status === "queued" || i.status === "uploading" || i.status === "failed");
    if (this.items.length === 0) this.ignored = 0;
    this.emit();
  }

  private current: Promise<void> | null = null;

  /** Work through every queued file, one at a time. Idempotent while running. */
  drain(): Promise<void> {
    if (this.current) return this.current;
    this.current = (async () => {
      this.running = true;
      this.emit();
      try {
        for (;;) {
          const item = this.items.find((i) => i.status === "queued");
          if (!item) break;
          this.patch(item.id, { status: "uploading" });
          const result = await this.process(item);
          this.patch(item.id, result);
        }
      } finally {
        this.running = false;
        this.current = null;
        this.emit();
      }
    })();
    return this.current;
  }

  private async process(item: QueueItem<F>): Promise<Pick<QueueItem<F>, "status" | "reason">> {
    // The same gate the route applies, before reading a byte: a 300MB video
    // renamed .jpg is not hashed, let alone uploaded.
    const check = checkPhotoUpload({ type: item.type, size: item.file.size });
    if (!check.ok) return { status: "rejected", reason: check.reason };

    let hash: string | null = null;
    try {
      hash = await this.deps.hash(item.file);
    } catch {
      hash = null; // no pre-check; the route still recognises a duplicate
    }

    if (hash) {
      if (this.seen.has(hash)) return { status: "duplicate" };
      let known = false;
      try {
        known = await this.deps.exists(hash);
      } catch {
        known = false;
      }
      if (known) {
        this.seen.add(hash);
        return { status: "duplicate" };
      }
    }

    try {
      const outcome = await this.deps.upload(item.file, item.type, hash);
      if (hash && outcome.kind !== "rejected") this.seen.add(hash);
      if (outcome.kind === "done") return { status: "done" };
      if (outcome.kind === "duplicate") return outcome.filled ? { status: "duplicate", reason: "filled" } : { status: "duplicate" };
      return { status: "rejected", reason: outcome.reason };
    } catch (err) {
      return { status: "failed", reason: err instanceof Error && err.message ? err.message : "upload_failed" };
    }
  }
}
