/**
 * The notification area's record (RFC-026, migration 104): what the
 * pipeline sent to each device, kept 14 days so it can be looked up.
 *
 * sendPushToMultiple calls `record` once per notification with the targets
 * it is about to deliver to, after every rule of the pipeline has picked
 * them: the family, the person a push is for, each device's switch for the
 * kind of push and its quiet hours. One row per device, web push and desktop
 * app alike, whether the delivery then works or not: the area is where a
 * missed notification is looked up, a failed one most of all.
 *
 * A record that fails never holds up or stops the delivery; it is logged.
 *
 * Pure helpers first (tested without a database), then the store.
 */
import { safeDesktopPath } from "./desktop";

/** How long a device's notifications are kept (RFC-026 §2). */
export const INBOX_RETENTION_DAYS = 14;

const TITLE_MAX = 200;
const BODY_MAX = 1000;
const TAG_MAX = 200;

function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

export interface InboxRow {
  family_id: string;
  device_id: string;
  title: string;
  body: string;
  url: string;
  tag: string | null;
}

/**
 * The rows for one notification: one per device among the targets, however
 * many browser rows a device has. Cut to the sizes the table allows, the
 * path checked to be one of the server's own (as the desktop outbox does).
 */
export function inboxRows(
  targets: readonly { family_id: string; device_id: string }[],
  payload: { title: string; body?: string | null; url?: string | null; tag?: string | null },
): InboxRow[] {
  const seen = new Set<string>();
  const rows: InboxRow[] = [];
  for (const t of targets) {
    if (!t.device_id || !t.family_id || seen.has(t.device_id)) continue;
    seen.add(t.device_id);
    rows.push({
      family_id: t.family_id,
      device_id: t.device_id,
      title: cut(payload.title || "Tiedenwerk", TITLE_MAX),
      body: cut(payload.body ?? "", BODY_MAX),
      url: safeDesktopPath(payload.url),
      tag: payload.tag ? cut(payload.tag, TAG_MAX) : null,
    });
  }
  return rows;
}

/** The oldest moment still kept. */
export function retentionCutoff(now: Date): Date {
  return new Date(now.getTime() - INBOX_RETENTION_DAYS * 24 * 60 * 60 * 1000);
}

export interface NotificationInbox {
  record(rows: InboxRow[]): Promise<void>;
  /** Removes rows created before `before`. */
  sweep(before: Date): Promise<void>;
}

// The admin client is untyped for this table until the generated types
// carry it everywhere it is imported.
type Db = any;

/** The store, on the service role (row-level security is for the browser). */
export function databaseInbox(db: () => Db | Promise<Db>): NotificationInbox {
  return {
    async record(rows) {
      if (rows.length === 0) return;
      const { error } = await (await db()).from("device_notifications").insert(rows);
      if (error) throw new Error(error.message ?? String(error));
    },
    async sweep(before) {
      const { error } = await (await db()).from("device_notifications").delete().lt("created_at", before.toISOString());
      if (error) throw new Error(error.message ?? String(error));
    },
  };
}

let inbox: NotificationInbox | null = null;

/** The inbox of this process (tests pass their own where a function takes one). */
export function notificationInbox(): NotificationInbox {
  if (!inbox) {
    // Loaded when first used, so the sender's unit specs never reach for the
    // server's database settings at import time.
    inbox = databaseInbox(async () => (await import("@/lib/db/server")).createAdminClient());
  }
  return inbox;
}

/**
 * Records one notification for its targets. Never throws: the delivery goes
 * on whatever happens here.
 */
export async function recordSent(
  targets: readonly { family_id: string; device_id: string }[],
  payload: { title: string; body?: string | null; url?: string | null; tag?: string | null },
  store: NotificationInbox = notificationInbox(),
): Promise<void> {
  try {
    await store.record(inboxRows(targets, payload));
  } catch (error) {
    console.error("[notification-area] Could not record a notification; it is delivered anyway:", error);
  }
}
