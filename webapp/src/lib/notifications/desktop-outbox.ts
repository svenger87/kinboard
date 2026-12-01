/**
 * The desktop app's outbox (RFC-025 §14, migration 101): where a push for a
 * desktop device waits until the app fetches it.
 *
 * tiedenwerk.desktop_notifications is not served by PostgREST; it is read
 * over the same direct connection settings as the live-updates hub
 * (server-identity.ts does the same). A new row is announced on a channel of
 * its own, so an inbox request waiting in any server process answers at once
 * instead of at its next look.
 */
import postgres from "postgres";
import { DESKTOP_MAX_AGE_SECONDS, type DesktopNotificationRow } from "./desktop";

export const DESKTOP_CHANNEL = "tiedenwerk_desktop_notifications";

export interface DesktopNotification {
  id: string;
  title: string;
  body: string;
  url: string | null;
  tag: string | null;
  created_at: string;
}

export interface DesktopOutbox {
  enqueue(rows: DesktopNotificationRow[]): Promise<void>;
  /** What waits for this device, handed out once (the function marks it delivered). */
  claim(familyId: string, deviceId: string): Promise<DesktopNotification[]>;
  /** Drops what waits for a device that turned notifications off. */
  discard(familyId: string, deviceId: string): Promise<void>;
  /** Removes rows older than `before`, delivered or not. */
  sweep(before: Date): Promise<void>;
  /** Resolves when something is queued for the device, after `ms`, or on abort. */
  waitFor(deviceId: string, ms: number, signal?: AbortSignal): Promise<void>;
}

type Sql = ReturnType<typeof postgres>;

let connection: Sql | null = null;

function sql(): Sql {
  if (!connection) {
    connection = postgres({
      host: process.env.POSTGRES_HOST || "localhost",
      port: Number(process.env.POSTGRES_PORT || 5432),
      user: process.env.POSTGRES_USER || "postgres",
      password: process.env.POSTGRES_PASSWORD,
      database: process.env.POSTGRES_DB || "postgres",
      max: 2,
      idle_timeout: 60,
      fetch_types: false,
      connect_timeout: 10,
      connection: { application_name: "tiedenwerk-desktop-notifications" },
      onnotice: () => {},
    });
  }
  return connection;
}

/** Requests waiting per device in this process. */
const waiting = new Map<string, Set<() => void>>();
let listening: Promise<void> | null = null;

function wake(deviceId: string) {
  const set = waiting.get(deviceId);
  if (!set) return;
  waiting.delete(deviceId);
  for (const resolve of set) resolve();
}

function listen(): Promise<void> {
  if (!listening) {
    listening = sql()
      .listen(DESKTOP_CHANNEL, (payload) => wake(payload))
      .then(() => undefined)
      .catch((err) => {
        // Without the channel a waiting request answers at its timeout: a
        // notification is late by up to that, never lost.
        console.error("[desktop-notifications] LISTEN failed:", err);
        listening = null;
      });
  }
  return listening;
}

export function databaseOutbox(): DesktopOutbox {
  return {
    async enqueue(rows) {
      if (rows.length === 0) return;
      const db = sql();
      await db`INSERT INTO tiedenwerk.desktop_notifications ${db(rows, "family_id", "device_id", "title", "body", "url", "tag")}`;
      for (const deviceId of new Set(rows.map((r) => r.device_id))) {
        // This process's own requests without a round trip; the others by the channel.
        wake(deviceId);
        await db.notify(DESKTOP_CHANNEL, deviceId).catch(() => {});
      }
    },
    async claim(familyId, deviceId) {
      const rows = await sql()<DesktopNotification[]>`
        SELECT id, title, body, url, tag, created_at
          FROM tiedenwerk.desktop_notifications_claim(
                 ${familyId}::uuid, ${deviceId}::uuid, make_interval(secs => ${DESKTOP_MAX_AGE_SECONDS}))`;
      return rows.map((r) => ({ ...r, created_at: new Date(r.created_at).toISOString() }));
    },
    async discard(familyId, deviceId) {
      await sql()`DELETE FROM tiedenwerk.desktop_notifications
                   WHERE family_id = ${familyId}::uuid AND device_id = ${deviceId}::uuid AND delivered_at IS NULL`;
    },
    async sweep(before) {
      await sql()`DELETE FROM tiedenwerk.desktop_notifications WHERE created_at < ${before}`;
    },
    async waitFor(deviceId, ms, signal) {
      await listen();
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          waiting.get(deviceId)?.delete(finish);
          if (waiting.get(deviceId)?.size === 0) waiting.delete(deviceId);
          signal?.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, ms);
        if (!waiting.has(deviceId)) waiting.set(deviceId, new Set());
        waiting.get(deviceId)!.add(finish);
        signal?.addEventListener("abort", finish);
        if (signal?.aborted) finish();
      });
    },
  };
}

let outbox: DesktopOutbox | null = null;

/** The outbox of this process (tests pass their own where a function takes one). */
export function desktopOutbox(): DesktopOutbox {
  if (!outbox) outbox = databaseOutbox();
  return outbox;
}
