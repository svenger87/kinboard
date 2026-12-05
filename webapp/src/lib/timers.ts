/**
 * Kitchen timers, shared between the session routes (`/api/timers`, the
 * panel and phones) and the Integration API (`/api/integration/v1/timers`,
 * an assistant calling `start_timer` / `stop_timer`). RFC-004 §2, RFC-012.
 *
 * Starting a timer is two writes: the row, and the `scheduled_notifications`
 * push that announces its end. Stopping one is also two: the push is
 * cancelled, then the row is stamped `dismissed_at`. Both callers must do
 * exactly the same, so it lives here once.
 *
 * The admin client carries the service role and bypasses RLS: every
 * statement here is scoped by `family_id` itself. The client is a parameter
 * so all of this is tested without a stack (e2e/integration-timers.spec.ts).
 */

import { createAdminClient } from "@/lib/db/server";
import { endsAt, remainingSeconds, timerState } from "@/lib/timer-math";
import type { Timer } from "@/types/database";

/** The slice of the Supabase client used here; a test passes a fake. */
export type TimerDb = ReturnType<typeof createAdminClient>;

/** 24 hours: RFC-012's bound for an assistant's timer. */
export const MAX_TIMER_SECONDS = 86_400;
export const MAX_TIMER_LABEL = 60;
/** Not dismissed (running, paused or ringing) timers a family may have before an assistant is refused another. A paused timer counts. */
export const MAX_ACTIVE_TIMERS = 10;
/**
 * A ringing timer stops counting against the cap this long after it ran out.
 * One nobody dismisses (no screen shows the timers card) would otherwise hold
 * its place for ever, and ten of them would refuse every start.
 */
export const STALE_RINGING_MS = 60 * 60 * 1000;

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

/** Timers not yet dismissed — running, paused or ringing — newest first. */
export async function listActiveTimers(db: TimerDb, familyId: string) {
  return db
    .from("timers")
    .select("*")
    .eq("family_id", familyId)
    .is("dismissed_at", null)
    .order("started_at", { ascending: false });
}

/**
 * How many of the family's timers count against MAX_ACTIVE_TIMERS: not
 * dismissed, and not ringing for more than STALE_RINGING_MS. A paused one
 * always counts: it has not run out. The end is `started_at +
 * duration_seconds + paused_seconds`, which PostgREST cannot compute in a
 * filter, so the rows are read and counted here; a family has a handful.
 * Throws on a database error.
 */
export async function countActiveTimers(db: TimerDb, familyId: string, now = new Date()): Promise<number> {
  const { data, error } = await db
    .from("timers")
    .select("started_at, duration_seconds, paused_at, paused_seconds")
    .eq("family_id", familyId)
    .is("dismissed_at", null);
  if (error) throw error;
  const cutoff = now.getTime() - STALE_RINGING_MS;
  return ((data ?? []) as Timer[])
    .filter((row) => row.paused_at || endsAt(row) >= cutoff)
    .length;
}

/**
 * Start a timer, and queue the push that announces its end.
 *
 * The push is a `scheduled_notifications` row rather than anything new: the
 * existing processor runs every 30 seconds and sends whatever is due. It is
 * tagged with `related_entity_type: "timer"` and the timer's id so that
 * cancelling can find and delete it — see `cancelScheduledPush`.
 *
 * Returns the insert's own `{ data, error }`; the push failing never fails
 * the timer.
 */
export async function startTimer(
  db: TimerDb,
  familyId: string,
  label: string | null,
  durationSeconds: number,
) {
  const { data: timer, error } = await db
    .from("timers")
    .insert({ family_id: familyId, label, duration_seconds: durationSeconds })
    .select()
    .single();

  if (error || !timer) return { timer: null, error };

  await queueEndPush(db, familyId, timer as Timer);
  return { timer, error: null };
}

/**
 * Queue the push that announces a timer's end, at the end it has now: on
 * start, and again on resume, when a pause has moved it.
 *
 * A failure here must not fail the timer itself — the panel still counts
 * down and still rings; only the phone push is lost.
 */
async function queueEndPush(db: TimerDb, familyId: string, timer: Timer) {
  // `title` is written in English because `scheduled_notifications.title` is
  // `NOT NULL` and nothing has resolved the recipient's locale yet at insert
  // time — it's a sensible fallback if it's ever read directly, not what
  // gets sent. The send side (process-notifications' `case "timer"`) renders
  // the real, locale-aware push through `getPushTranslator`, and needs the
  // label on its own rather than baked into a sentence, so it goes in `data`.
  const dueAt = new Date(endsAt(timer));
  const { error: notifyError } = await db.from("scheduled_notifications").insert({
    family_id: familyId,
    notification_type: "timer",
    scheduled_for: dueAt.toISOString(),
    title: timer.label ? `${timer.label} is ready` : "Timer finished",
    body: null,
    data: timer.label ? { label: timer.label } : null,
    related_entity_type: "timer",
    related_entity_id: timer.id,
  });
  if (notifyError) {
    console.error("[timers] could not schedule the push:", notifyError);
  }
}

/**
 * Cancel the queued push for a timer.
 *
 * Without this, stopping a timer early leaves its notification queued and the
 * phone buzzes for something that no longer exists. `related_entity_type` and
 * `related_entity_id` are exactly the handle for it.
 */
export async function cancelScheduledPush(db: TimerDb, familyId: string, timerId: string, endingAt?: number) {
  let query = db
    .from("scheduled_notifications")
    .delete()
    .eq("family_id", familyId)
    .eq("related_entity_type", "timer")
    .eq("related_entity_id", timerId);
  // Only the push queued for that end (stalePushes' second of slack).
  if (endingAt !== undefined) {
    query = query
      .gt("scheduled_for", new Date(endingAt - 1000).toISOString())
      .lt("scheduled_for", new Date(endingAt + 1000).toISOString());
  }
  const { error } = await query;
  if (error) console.error("[timers] could not cancel the push:", error);
}

/**
 * Dismiss: the timer stops being shown, but the row stays. The caller has
 * already checked the timer belongs to `familyId`; the update is scoped by
 * family anyway.
 */
export async function dismissTimer(db: TimerDb, familyId: string, id: string) {
  await cancelScheduledPush(db, familyId, id);
  return db
    .from("timers")
    .update({ dismissed_at: new Date().toISOString() })
    .eq("id", id)
    .eq("family_id", familyId)
    .select()
    .single();
}

/**
 * Pause a running timer: its clock stops at `paused_at` on every screen, and
 * the push queued for the end it had is cancelled. Only a running timer can
 * be paused: the result is null for one that is missing, dismissed, already
 * paused or already ringing. The update only applies while the row is still
 * neither paused nor dismissed, so two screens pausing at once pause it once.
 *
 * Only the push for that end goes: deleting every push of the timer raced
 * with a resume on another screen, which queued its push for the new end
 * before this delete -- a step behind -- took that one too, and the running
 * timer rang without a push. Should a push outlive a pause anyway, the
 * sender drops it (stalePushes below).
 */
export async function pauseTimer(db: TimerDb, familyId: string, id: string, now = new Date()) {
  const { data: row, error } = await db.from("timers").select("*").eq("id", id).eq("family_id", familyId).maybeSingle();
  if (error) return { timer: null, error };
  if (!row || timerState(row as Timer, now) !== "running") return { timer: null, error: null };

  const { data, error: updateError } = await db
    .from("timers")
    .update({ paused_at: now.toISOString() })
    .eq("id", id)
    .eq("family_id", familyId)
    .is("paused_at", null)
    .is("dismissed_at", null)
    .select()
    .maybeSingle();
  if (updateError || !data) return { timer: null, error: updateError };
  await cancelScheduledPush(db, familyId, id, endsAt(row as Timer));
  return { timer: data as Timer, error: null };
}

/**
 * Resume a paused timer: the pause is added to `paused_seconds`, so the timer
 * runs out that much later, and the push that announces its end is queued
 * again for the new end. The result is null for a timer that is missing,
 * dismissed or not paused. The update only applies to the pause it read
 * (`paused_at` unchanged), so two screens resuming at once add it once.
 */
export async function resumeTimer(db: TimerDb, familyId: string, id: string, now = new Date()) {
  const { data: row, error } = await db.from("timers").select("*").eq("id", id).eq("family_id", familyId).maybeSingle();
  if (error) return { timer: null, error };
  const paused = row as Timer | null;
  if (!paused || paused.dismissed_at || !paused.paused_at) return { timer: null, error: null };

  // Rounded down: a resumed timer never shows more time than it had when it
  // was paused (rounding to nearest put a second back on half the time).
  const pausedFor = Math.max(0, Math.floor((now.getTime() - Date.parse(paused.paused_at)) / 1000));
  const { data, error: updateError } = await db
    .from("timers")
    .update({ paused_at: null, paused_seconds: (paused.paused_seconds ?? 0) + pausedFor })
    .eq("id", id)
    .eq("family_id", familyId)
    .eq("paused_at", paused.paused_at)
    .is("dismissed_at", null)
    .select()
    .maybeSingle();
  if (updateError || !data) return { timer: null, error: updateError };
  await queueEndPush(db, familyId, data as Timer);
  return { timer: data as Timer, error: null };
}

/** What the sender needs of a timer to know whether its push still holds. */
export type TimerPushCheck = Pick<Timer, "id" | "started_at" | "duration_seconds" | "paused_at" | "paused_seconds" | "dismissed_at">;

/**
 * The queued timer pushes to drop rather than send, by id: the timer is gone,
 * dismissed or paused, or it no longer ends when the push was queued for (a
 * pause and resume moved it; the resume queued a push of its own). Of the
 * pushes still right for one timer, one is sent. Two screens pausing,
 * resuming and dismissing the same timer at once could otherwise leave a
 * push queued for a timer nobody is waiting on.
 *
 * `timers` is what the sender read just now, by the pushes' timer ids; a
 * push whose timer it did not read could not be checked, and is kept only
 * when `timers` is null (the read failed: sending one late is a smaller harm
 * than never ringing).
 */
export function stalePushes<T extends { id: string; notification_type: string; related_entity_id: string | null; scheduled_for: string }>(
  pending: readonly T[],
  timers: readonly TimerPushCheck[] | null,
): string[] {
  if (timers === null) return [];
  const byId = new Map(timers.map((timer) => [timer.id, timer]));
  const stale: string[] = [];
  const sent = new Set<string>();
  for (const n of pending) {
    if (n.notification_type !== "timer" || !n.related_entity_id) continue;
    const timer = byId.get(n.related_entity_id);
    const holds = timer && !timer.dismissed_at && !timer.paused_at
      // Queued as new Date(endsAt).toISOString(); a second is plenty for
      // the database's microseconds against JavaScript's milliseconds.
      && Math.abs(endsAt(timer as Timer) - Date.parse(n.scheduled_for)) < 1000;
    if (!holds || sent.has(n.related_entity_id)) {
      stale.push(n.id);
      continue;
    }
    sent.add(n.related_entity_id);
  }
  return stale;
}

/** Remove the row outright (the session route's DELETE). */
export async function deleteTimer(db: TimerDb, familyId: string, id: string) {
  await cancelScheduledPush(db, familyId, id);
  return db.from("timers").delete().eq("id", id).eq("family_id", familyId);
}

// ---------------------------------------------------------------------------
// The Integration API's side: input rules and the shape an assistant reads.
// ---------------------------------------------------------------------------

export interface TimerInput {
  label: string | null;
  duration_seconds: number;
}

/**
 * `duration_seconds` a whole number from 1 to 86400; `label` optional, at
 * most 60 characters once trimmed, empty meaning none. Stricter than the
 * session route, which rounds any positive number: an assistant sending
 * 90.5 seconds or a week has misunderstood something, and saying so beats
 * guessing.
 */
export function parseTimerInput(body: Record<string, unknown>): Result<TimerInput> {
  const duration = body.duration_seconds;
  if (typeof duration !== "number" || !Number.isInteger(duration) || duration < 1 || duration > MAX_TIMER_SECONDS) {
    return { ok: false, error: `\`duration_seconds\` must be a whole number from 1 to ${MAX_TIMER_SECONDS}` };
  }
  let label: string | null = null;
  if (body.label !== undefined && body.label !== null) {
    if (typeof body.label !== "string") {
      return { ok: false, error: "`label` must be a string" };
    }
    label = body.label.trim() || null;
    if (label && label.length > MAX_TIMER_LABEL) {
      return { ok: false, error: `\`label\` may be at most ${MAX_TIMER_LABEL} characters` };
    }
  }
  return { ok: true, value: { label, duration_seconds: duration } };
}

export interface TimerView {
  id: string;
  label: string | null;
  duration_seconds: number;
  started_at: string;
  /** Null while paused: it runs out once resumed. */
  ends_at: string | null;
  remaining_seconds: number;
  /** `ringing`: the time is up and nobody has dismissed it yet. `paused`: its time stands still. */
  state: "running" | "paused" | "ringing";
}

type TimerRow = Pick<Timer, "id" | "label" | "duration_seconds" | "started_at" | "dismissed_at">;

export function timerView(row: TimerRow, now: Date): TimerView {
  const timer = row as Timer;
  const state = timerState(timer, now);
  return {
    id: row.id,
    label: row.label,
    duration_seconds: row.duration_seconds,
    started_at: row.started_at,
    ends_at: timer.paused_at ? null : new Date(endsAt(timer)).toISOString(),
    remaining_seconds: remainingSeconds(timer, now),
    state: state === "running" || state === "paused" ? state : "ringing",
  };
}

/** The family's running and ringing timers, the one due soonest first. Throws on a database error. */
export async function readActiveTimers(familyId: string, now = new Date(), db: TimerDb = createAdminClient()): Promise<TimerView[]> {
  const { data, error } = await listActiveTimers(db, familyId);
  if (error) throw error;
  return ((data ?? []) as TimerRow[])
    .map((row) => timerView(row, now))
    // The one due soonest first; paused ones, which are due at no time yet, after them.
    .sort((a, b) =>
      a.ends_at && b.ends_at ? a.ends_at.localeCompare(b.ends_at) : a.ends_at ? -1 : b.ends_at ? 1 : a.remaining_seconds - b.remaining_seconds,
    );
}

export type StartOutcome =
  | { status: "started"; timer: TimerView }
  | { status: "too_many"; active: number };

/**
 * Start a timer through the Integration API. With `capped` (an assistant's
 * token, `context.assistant`) it is refused once the family already has
 * MAX_ACTIVE_TIMERS that count (see countActiveTimers); a hand-made token,
 * such as Home Assistant's, is not capped, as the panel is not. Counted
 * before the insert, so two calls racing at 9 can both get through — a soft
 * cap, which is all it needs to be: it stops a runaway loop, not a
 * determined caller. Throws on a database error.
 */
export async function startIntegrationTimer(
  familyId: string,
  input: TimerInput,
  options: { capped: boolean; now?: Date },
  db: TimerDb = createAdminClient(),
): Promise<StartOutcome> {
  const now = options.now ?? new Date();
  if (options.capped) {
    const active = await countActiveTimers(db, familyId, now);
    if (active >= MAX_ACTIVE_TIMERS) return { status: "too_many", active };
  }
  const { timer, error } = await startTimer(db, familyId, input.label, input.duration_seconds);
  if (error || !timer) throw error ?? new Error("could not start the timer");
  return { status: "started", timer: timerView(timer, now) };
}

/**
 * Stop a timer for an assistant — the same dismiss as the panel's ✕.
 * `false` when there is no such timer in this family, or it is already
 * dismissed (it is no longer on any screen, so there is nothing to stop).
 * Throws on a database error.
 */
export async function stopTimerForAssistant(
  familyId: string,
  id: string,
  db: TimerDb = createAdminClient(),
): Promise<boolean> {
  const { data: existing, error: selectError } = await db
    .from("timers")
    .select("id")
    .eq("id", id)
    .eq("family_id", familyId)
    .is("dismissed_at", null)
    .maybeSingle();
  if (selectError) throw selectError;
  if (!existing) return false;
  const { error } = await dismissTimer(db, familyId, id);
  if (error) throw error;
  return true;
}
