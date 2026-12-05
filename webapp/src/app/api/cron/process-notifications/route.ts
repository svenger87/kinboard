import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/db/server";
import { sendPushToMultiple, isVapidConfigured, DatabaseSubscription, deactivateGoneSubscriptions } from "@/lib/push-sender";
import { formatEventTime } from "@/lib/notifications/format";
import { getPushTranslator } from "@/lib/notifications/messages";
import { getFamilyFormat } from "@/lib/family-locale";
import { recordHeartbeat } from "@/lib/heartbeat";
import { endedCameraPushes } from "@/lib/camera-takeover";
import { stalePushes as staleTimerPushes, type TimerPushCheck } from "@/lib/timers";
import { desktopOutbox } from "@/lib/notifications/desktop-outbox";
import { databaseInbox, retentionCutoff } from "@/lib/notifications/inbox";
import type { PushSubscription } from "@/types/database";
import { clockTime, eligibleFromRead, getPreferenceColumn } from "@/lib/notifications/delivery";
import { familyTimeZone } from "@/lib/family-time";
import { NOTHING_SENT, deliverGroups, type GroupOutcome } from "@/lib/notifications/group-delivery";
import {
  REWARD_DECIDED, REWARD_REQUESTED, audienceFor, batchKey, filterAudience, rewardPushPayload, type DeviceOwnerRow,
} from "@/lib/notifications/rewards";
import { requireCronAuth } from "@/lib/cron-auth";

export const dynamic = "force-dynamic";

interface ScheduledNotification {
  id: string;
  family_id: string;
  notification_type: string;
  scheduled_for: string;
  title: string;
  body: string | null;
  data: Record<string, string> | null;
  related_entity_type: string | null;
  related_entity_id: string | null;
  processed: boolean;
}

/**
 * POST /api/cron/process-notifications
 * Polls scheduled_notifications for unprocessed rows, batches by family+type,
 * respects preferences/quiet hours, sends push notifications, marks processed.
 *
 * Called by Ofelia cron every 30 seconds.
 */
/**
 * Split queued reminders into those still worth sending and those whose event
 * has been deleted or moved.
 *
 * Only calendar reminders are checked — they are the ones that carry a start
 * time, and the only ones a user can invalidate by editing something after
 * the reminder was queued. Anything else passes through untouched.
 *
 * A lookup failure keeps the reminder. Sending a reminder for an event that
 * did happen is a much smaller harm than silently swallowing every reminder
 * because a query failed.
 */
async function dropStaleEventReminders(
  supabase: any,
  pending: ScheduledNotification[],
): Promise<{ kept: ScheduledNotification[]; stale: string[] }> {
  const eventReminders = pending.filter(
    (n) => n.related_entity_type === "event" && n.related_entity_id,
  );
  if (eventReminders.length === 0) return { kept: pending, stale: [] };

  const ids = [...new Set(eventReminders.map((n) => n.related_entity_id as string))];
  const { data, error } = await supabase
    .from("events")
    .select("id, start_at")
    .in("id", ids);

  if (error) {
    console.error("[process-notifications] Could not verify events, sending anyway:", error);
    return { kept: pending, stale: [] };
  }

  const startById = new Map<string, string>(
    ((data ?? []) as Array<{ id: string; start_at: string }>).map((e) => [e.id, e.start_at]),
  );

  const stale = new Set<string>();
  for (const reminder of eventReminders) {
    const currentStart = startById.get(reminder.related_entity_id as string);

    // Event deleted.
    if (!currentStart) {
      stale.add(reminder.id);
      continue;
    }

    // Event moved. The scheduler adds a fresh row for the new start_at, so
    // without this the user gets both — one at the old time, one at the new.
    const scheduledStart = reminder.data?.start_at as string | undefined;
    if (scheduledStart && new Date(scheduledStart).getTime() !== new Date(currentStart).getTime()) {
      stale.add(reminder.id);
    }
  }

  return {
    kept: pending.filter((n) => !stale.has(n.id)),
    stale: [...stale],
  };
}

/**
 * The timers the queued timer pushes are for, as they are now; null when the
 * read failed, so every push is kept (lib/timers.ts stalePushes).
 */
async function readTimersFor(supabase: any, pending: ScheduledNotification[]): Promise<TimerPushCheck[] | null> {
  const ids = [...new Set(pending.filter((n) => n.notification_type === "timer" && n.related_entity_id).map((n) => n.related_entity_id as string))];
  if (ids.length === 0) return [];
  const { data, error } = await supabase
    .from("timers")
    .select("id, started_at, duration_seconds, paused_at, paused_seconds, dismissed_at")
    .in("id", ids);
  if (error) {
    console.error("[process-notifications] Could not verify timers, sending anyway:", error);
    return null;
  }
  return (data ?? []) as TimerPushCheck[];
}

// How long a delivered notification is kept, and how often we bother looking.
const RETENTION_DAYS = 30;
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

// Module scope, so it survives between requests in the same server process and
// resets on deploy. Losing it just means one extra sweep after a restart.
let lastSweepAt = 0;

/**
 * Delete delivered notifications older than the retention window.
 *
 * Nothing ever removed these rows. The queue is written by database triggers
 * on every shopping item and every todo, plus one row per calendar reminder,
 * birthday and meal plan — a couple of rows a day for an ordinary family, none
 * of which are read again once processed, all of which sit in a table every
 * request has to scan past. Over a few years of a dashboard that is meant to
 * run untouched, that is the table that quietly grows.
 *
 * This lives here rather than in a database job because the row lifecycle
 * already lives here: this route is what marks rows processed, and it is
 * already scheduled. Adding pg_cron entries or another ofelia job would mean a
 * second thing to configure, and one more place to look when notifications
 * misbehave.
 *
 * Thirty days is far outside every scheduler's idempotency lookback — the
 * calendar scheduler matches an existing row on the event's exact start_at
 * (written minutes before the event), and the birthday and meal-prep
 * schedulers only ask whether they already enqueued something *today*. So a
 * deleted row can never cause a duplicate send.
 *
 * Failure is logged and swallowed. Housekeeping must never stop delivery.
 */
async function sweepOldNotifications(supabase: ReturnType<typeof createAdminClient>): Promise<void> {
  const now = Date.now();
  if (now - lastSweepAt < SWEEP_INTERVAL_MS) return;
  lastSweepAt = now;

  const cutoff = new Date(now - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();

  // Only processed rows. An unprocessed row older than the cutoff is a
  // reminder that never went out, which is a bug worth being able to see.
  const { error: queueError } = await supabase
    .from("scheduled_notifications")
    .delete()
    .eq("processed", true)
    .lt("scheduled_for", cutoff);

  if (queueError) {
    console.error("[process-notifications] Retention sweep (queue) failed:", queueError);
  }

  const { error: logError } = await supabase
    .from("notification_logs")
    .delete()
    .lt("created_at", cutoff);

  if (logError) {
    console.error("[process-notifications] Retention sweep (logs) failed:", logError);
  }

  // The desktop app's outbox (RFC-025 §14): a row is handed out within an
  // hour or never, so a day keeps every one long past its use.
  await desktopOutbox()
    .sweep(new Date(now - 24 * 60 * 60 * 1000))
    .catch((err) => console.error("[process-notifications] Retention sweep (desktop outbox) failed:", err));

  // The notification area (RFC-026 §2): what each device was sent, 14 days.
  await databaseInbox(() => supabase)
    .sweep(retentionCutoff(new Date(now)))
    .catch((err) => console.error("[process-notifications] Retention sweep (notification area) failed:", err));
}

export async function POST(request: NextRequest) {
  // Validate cron secret
  const denied = await requireCronAuth(request);
  if (denied) return denied;

  // This job runs every 30 seconds, which is what makes it the useful
  // heartbeat: the daily jobs would leave /api/health unable to tell "the
  // worker is down" from "it is not 08:00 yet".
  //
  // After the secret check, so an unauthenticated caller cannot fake a healthy
  // worker. Before the work, so a worker that is running but failing still
  // reports as alive — "not running" and "running and erroring" have different
  // fixes and should not look identical from outside.
  await recordHeartbeat();

  const supabase = createAdminClient();

  // Before the VAPID gate on purpose. The triggers that fill the queue fire
  // whether or not push is set up, so an install that never configured
  // notifications is exactly the one whose queue would otherwise grow forever
  // with nothing ever draining it.
  await sweepOldNotifications(supabase);

  if (!isVapidConfigured()) {
    return NextResponse.json({ error: "Push not configured" }, { status: 503 });
  }

  // Fetch all unprocessed notifications scheduled for now or earlier
  const { data: pendingData, error: fetchError } = await supabase
    .from("scheduled_notifications")
    .select("*")
    .eq("processed", false)
    .lte("scheduled_for", new Date().toISOString())
    .order("scheduled_for", { ascending: true })
    .limit(200);

  if (fetchError) {
    console.error("[process-notifications] Error fetching pending:", fetchError);
    return NextResponse.json({ error: "Failed to fetch pending notifications" }, { status: 500 });
  }

  const allPending = (pendingData || []) as ScheduledNotification[];

  if (allPending.length === 0) {
    return NextResponse.json({ processed: 0, sent: 0 });
  }

  // A queued reminder is a snapshot of an event taken up to ten minutes
  // earlier. Nothing rechecked it before sending, so a cancelled appointment
  // still announced itself at the old time, and a rescheduled one announced
  // itself twice — once from the stale row, once from the fresh row the
  // scheduler correctly added for the new start.
  //
  // scheduled_notifications.related_entity_id has no foreign key (it points
  // at whichever table related_entity_type names), so there's no cascade to
  // lean on. Check the event is still there, and still starts when this row
  // was written for, right before sending.
  const { kept: current, stale: staleReminders } = await dropStaleEventReminders(supabase, allPending);

  // A camera push says the camera is live on the screens now. Once the
  // takeover it announces has ended that is no longer true, so a tick that
  // runs late — or a worker that was down for a while — drops it instead.
  const endedCameras = endedCameraPushes(current, new Date());
  // A timer push is a snapshot of the timer's end when it was queued; two
  // screens pausing, resuming or dismissing at once could leave one queued
  // for a timer that is dismissed, paused or now ends later. Read the
  // timers again and send only what still holds (lib/timers.ts).
  const staleTimers = staleTimerPushes(current, await readTimersFor(supabase, current));
  const pending = current.filter((n) => !endedCameras.includes(n.id) && !staleTimers.includes(n.id));
  const stale = [...staleReminders, ...endedCameras, ...staleTimers];

  if (stale.length > 0) {
    // Marked processed rather than deleted: the row is the record that a
    // reminder was scheduled, and the scheduler's idempotency check reads
    // rows regardless of processed state.
    const { error: staleError } = await supabase
      .from("scheduled_notifications")
      .update({ processed: true })
      .in("id", stale);
    if (staleError) {
      console.error("[process-notifications] Failed to retire stale reminders:", staleError);
    } else {
      console.log(
        `[process-notifications] Retired ${staleReminders.length} reminder(s) for events that were deleted or moved` +
          (endedCameras.length > 0 ? ` and ${endedCameras.length} camera push(es) whose takeover had ended` : "") +
          (staleTimers.length > 0 ? ` and ${staleTimers.length} timer push(es) whose timer was dismissed, paused or moved` : ""),
      );
    }
  }

  if (pending.length === 0) {
    return NextResponse.json({ processed: stale.length, sent: 0, stale: stale.length });
  }

  // Group by family_id + notification_type, and by addressee for a push
  // that goes to one person's device (a reward decision: lib/notifications/rewards.ts).
  const groups = new Map<string, ScheduledNotification[]>();
  for (const notif of pending) {
    const key = batchKey(notif);
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key)!.push(notif);
  }

  // Groups are keyed by family_id + notification_type, so the same family
  // can appear in more than one group per cron tick. Cache the resolved
  // locale per family so we hit `settings` at most once per family per run.
  const localeCache = new Map<string, ReturnType<typeof getFamilyFormat>>();
  function localeForFamily(familyId: string): ReturnType<typeof getFamilyFormat> {
    let cached = localeCache.get(familyId);
    if (!cached) {
      cached = getFamilyFormat(familyId);
      localeCache.set(familyId, cached);
    }
    return cached;
  }

  const zoneCache = new Map<string, Promise<string>>();
  function zoneForFamily(familyId: string): Promise<string> {
    let cached = zoneCache.get(familyId);
    if (!cached) {
      cached = familyTimeZone(familyId, supabase);
      zoneCache.set(familyId, cached);
    }
    return cached;
  }

  // One group: everything up to the push, then the mark, then the push
  // (lib/notifications/group-delivery.ts says why in that order).
  async function sendGroup(
    notifications: ScheduledNotification[],
    claim: () => Promise<ScheduledNotification[]>,
  ): Promise<GroupOutcome> {
    const familyId = notifications[0].family_id;
    const notificationType = notifications[0].notification_type;

    // Collect source device IDs to exclude from recipients
    const sourceDeviceIds = new Set<string>();
    for (const n of notifications) {
      const srcId = n.data?.source_device_id;
      if (srcId) sourceDeviceIds.add(srcId);
    }

    // Get active subscriptions for this family, excluding source devices
    const { data: subsData } = await supabase
      .from("push_subscriptions")
      .select("*")
      .eq("family_id", familyId)
      .eq("is_active", true);

    let subscriptions = (subsData || []) as PushSubscription[];

    // Exclude source devices
    if (sourceDeviceIds.size > 0) {
      subscriptions = subscriptions.filter(
        (sub) => !sourceDeviceIds.has(sub.device_id)
      );
    }

    // A push for some of the family's devices only: a child's reward request
    // to the parents', a decision to the child's own (lib/notifications/rewards.ts).
    const audience = audienceFor(notificationType, notifications[0].data);
    if (audience.kind !== "everyone" && subscriptions.length > 0) {
      const [{ data: devicesData, error: devicesError }, { data: childrenData, error: childrenError }] = await Promise.all([
        supabase.from("devices").select("id, person_id, is_kiosk").eq("family_id", familyId),
        supabase.from("people").select("id").eq("family_id", familyId).eq("is_child", true),
      ]);
      if (devicesError || childrenError) {
        // Unreadable: nobody rather than everybody. A request a parent misses
        // still waits in the inbox; one pushed to a sibling cannot be unsent.
        console.error("[process-notifications] Could not read device owners:", devicesError ?? childrenError);
        subscriptions = [];
      } else {
        subscriptions = filterAudience(
          subscriptions,
          audience,
          (devicesData ?? []) as DeviceOwnerRow[],
          new Set(((childrenData ?? []) as { id: string }[]).map((p) => p.id)),
        );
      }
    }

    if (subscriptions.length === 0) {
      // No recipients — marked processed anyway, by deliverGroups.
      return NOTHING_SENT;
    }

    // Check notification preferences
    const prefColumn = getPreferenceColumn(notificationType);
    const prefsRead = await supabase
      .from("notification_preferences")
      .select("device_id, quiet_hours_enabled, quiet_hours_start, quiet_hours_end" + (prefColumn ? `, ${prefColumn}` : ""))
      .eq("family_id", familyId);

    // Unreadable preferences: nobody, as for unreadable device owners above.
    // Quiet hours and switches cannot be honoured without them.
    // Quiet hours on the family's clock, not the server's.
    const timeZone = await zoneForFamily(familyId);
    const eligible = eligibleFromRead(subscriptions, prefsRead, notificationType, clockTime(new Date(), timeZone));

    if (eligible.length === 0) {
      return NOTHING_SENT;
    }

    const { locale, intlLocale } = await localeForFamily(familyId);
    const t = getPushTranslator(locale);

    // Marked processed now, before the push: from here on a failure loses
    // this push rather than repeating it every tick. Only the rows this run
    // won are sent, so an overlapping run cannot send them too.
    const claimed = await claim();
    if (claimed.length === 0) return NOTHING_SENT;

    // Build notification payload
    const { title, body, tag, url } = buildNotificationPayload(notificationType, claimed, t, intlLocale);

    const result = await sendPushToMultiple(eligible as DatabaseSubscription[], {
      title,
      body,
      tag,
      url,
    });

    await deactivateGoneSubscriptions(supabase, result.deactivated, "process-notifications");

    return { sent: result.sent, failed: result.failed };
  }

  const totals = await deliverGroups(groups.values(), sendGroup, {
    async claim(ids) {
      const { data, error } = await (supabase as any)
        .from("scheduled_notifications")
        .update({ processed: true })
        .in("id", ids)
        .eq("processed", false)
        .select("id");
      if (error) throw new Error(`could not mark ${ids.length} notification(s) processed: ${error.message ?? error}`);
      return ((data ?? []) as Array<{ id: string }>).map((r) => r.id);
    },
  });

  if (totals.sent > 0 || totals.failed > 0 || totals.errors > 0) {
    console.log(
      `[process-notifications] Processed ${totals.processed} notifications, sent ${totals.sent}, failed ${totals.failed}` +
        (totals.errors > 0 ? `, ${totals.errors} group(s) errored` : ""),
    );
  }

  return NextResponse.json({
    processed: totals.processed,
    sent: totals.sent,
    failed: totals.failed,
    errors: totals.errors,
    timestamp: new Date().toISOString(),
  });
}

/**
 * Build push notification payload from a batch of scheduled notifications
 */
function buildNotificationPayload(
  type: string,
  notifications: ScheduledNotification[],
  t: ReturnType<typeof getPushTranslator>,
  intlLocale: string,
): { title: string; body: string; tag: string; url: string } {
  switch (type) {
    case "shopping_collaborative": {
      const items = notifications.map((n) => n.data?.item_name || n.body || "");
      const title = items.length === 1 ? t("newItemOne") : t("newItemMany", { count: items.length });
      const body = items.length <= 3
        ? items.join(", ")
        : `${items.slice(0, 3).join(", ")} ${t("moreSuffix", { count: items.length - 3 })}`;
      // /einkaufen (not /shopping) so iOS scope-matches an installed
      // Shopping PWA on tap. The URL is rewritten to /shopping content
      // server-side; the URL itself stays /einkaufen for the PWA-launch
      // detection. See next.config.mjs's rewrites block.
      return { title, body, tag: "shopping-update", url: "/einkaufen" };
    }

    case "todo_assigned": {
      const items = notifications.map((n) => {
        const todoTitle = n.data?.todo_title || n.body || "";
        const personName = n.data?.person_name;
        return personName ? `${todoTitle} → ${personName}` : todoTitle;
      });
      const title = items.length === 1 ? t("todoAssignedOne") : t("todoAssignedMany", { count: items.length });
      const body = items.length <= 3
        ? items.join(", ")
        : `${items.slice(0, 3).join(", ")} ${t("moreSuffix", { count: items.length - 3 })}`;
      return { title, body, tag: "todo-update", url: "/todos" };
    }

    case "todo_created": {
      const items = notifications.map((n) => n.data?.todo_title || n.body || "");
      const title = items.length === 1 ? t("todoNewOne") : t("todoNewMany", { count: items.length });
      const body = items.length <= 3
        ? items.join(", ")
        : `${items.slice(0, 3).join(", ")} ${t("moreSuffix", { count: items.length - 3 })}`;
      return { title, body, tag: "todo-update", url: "/todos" };
    }

    case "calendar_reminder": {
      // Calendar reminders fire one-per-event by design; the batch is
      // typically 1 row, occasionally several if multiple events start
      // at the same time. Render a list when batched.
      if (notifications.length === 1) {
        const n = notifications[0];
        const eventTime = n.data?.start_at as string | undefined;
        const timeStr = eventTime ? formatEventTime(eventTime, intlLocale) : null;
        return {
          title: n.title || t("eventFallbackTitle"),
          body: timeStr ? t("eventStartsAt", { time: timeStr }) : t("eventStartsSoon"),
          // Tag uses event ID so a re-fired notification for the same event
          // replaces the previous toast rather than stacking.
          tag: `calendar-${n.related_entity_id ?? n.id}`,
          url: "/calendar",
        };
      }
      // Multiple events starting around the same time
      const titles = notifications.map((n) => n.title || t("eventFallbackTitle"));
      return {
        title: t("eventsMany", { count: notifications.length }),
        body: titles.length <= 3
          ? titles.join(", ")
          : `${titles.slice(0, 3).join(", ")} ${t("moreSuffix", { count: titles.length - 3 })}`,
        tag: "calendar-reminders",
        url: "/calendar",
      };
    }

    case "birthday_reminder": {
      // Enqueued by /api/cron/birthday-reminders, one row per birthday.
      // n.title is the person's name; n.data.days_until is a string
      // (JSONB round-trip) with 0 meaning "today".
      if (notifications.length === 1) {
        const n = notifications[0];
        const name = n.title || (n.data?.name as string | undefined) || "";
        const daysUntil = Number(n.data?.days_until ?? 0);
        const body = daysUntil <= 0 ? t("birthdayToday") : t("birthdayBody", { count: daysUntil });
        return {
          title: t("birthdayTitle", { name }),
          body,
          tag: `birthday-${n.related_entity_id ?? n.id}`,
          url: "/birthdays",
        };
      }
      // Multiple birthdays land in the same batch (rare, but possible
      // when several people share a notify-days-before offset).
      const names = notifications.map((n) => n.title || (n.data?.name as string | undefined) || "");
      return {
        title: t("birthdaysMany", { count: notifications.length }),
        body: names.length <= 3
          ? names.join(", ")
          : `${names.slice(0, 3).join(", ")} ${t("moreSuffix", { count: names.length - 3 })}`,
        tag: "birthday-reminders",
        url: "/birthdays",
      };
    }

    case "meal_prep_reminder": {
      // Enqueued by /api/cron/meal-prep-reminders, one row per family per
      // day — tomorrow's meal-plan entries are already pre-joined into a
      // single row's data.titles_json, so this always renders notifications[0].
      const n = notifications[0];
      let titles: string[] = [];
      try {
        titles = JSON.parse((n.data?.titles_json as string | undefined) ?? "[]");
      } catch {
        titles = [];
      }
      const body = titles.length <= 3
        ? titles.join(", ")
        : `${titles.slice(0, 3).join(", ")} ${t("moreSuffix", { count: titles.length - 3 })}`;
      return {
        title: t("mealPrepTitle"),
        body,
        tag: "meal-prep-reminder",
        url: "/meals",
      };
    }

    case "camera_live": {
      // Enqueued by show_camera (#335), one row per call. When two calls land
      // in one tick — two rings — the newest is the camera the screens show
      // now. The title at insert time is a fallback for a NOT NULL column.
      const n = notifications[notifications.length - 1];
      const camera = (n.data?.camera_name as string | undefined) || n.title;
      const cameraId = n.data?.camera_id as string | undefined;
      return {
        title: t("cameraLiveTitle", { camera }),
        body: t("cameraLiveBody"),
        // One tag for all of them: a second ring replaces the first push
        // rather than stacking another under it.
        tag: "camera-live",
        url: cameraId ? `/cameras?live=${encodeURIComponent(cameraId)}` : "/cameras",
      };
    }

    case "timer": {
      // Enqueued by /api/timers' POST, one row per timer. `data.label` is only
      // present when the timer has one (see that route) — the title written
      // at insert time is an English fallback for a NOT NULL column, not what
      // gets sent; this renders the real, locale-aware push.
      if (notifications.length === 1) {
        const n = notifications[0];
        const label = n.data?.label as string | undefined;
        return {
          title: label ? t("timerReadyTitle", { label }) : t("timerFinishedTitle"),
          body: t("timerBody"),
          // Its own tag: a timer ringing must not replace an unrelated push
          // (or be replaced by one) just because both used a shared tag.
          tag: `timer-${n.related_entity_id ?? n.id}`,
          url: "/",
        };
      }
      // Several timers due in the same 30-second tick — the cron interval,
      // not something a household is likely to do on purpose, but two
      // presets tapped a few seconds apart can still land together.
      const labels = notifications.map(
        (n) => (n.data?.label as string | undefined) || t("timerFinishedTitle"),
      );
      return {
        title: t("timersManyTitle", { count: notifications.length }),
        body: labels.length <= 3
          ? labels.join(", ")
          : `${labels.slice(0, 3).join(", ")} ${t("moreSuffix", { count: labels.length - 3 })}`,
        tag: "timer-alerts",
        url: "/",
      };
    }

    case REWARD_REQUESTED:
    case REWARD_DECIDED:
      // One child's request, or one child's answers: lib/notifications/rewards.ts.
      return rewardPushPayload(type, notifications, t as unknown as Parameters<typeof rewardPushPayload>[2]);

    default: {
      const title = notifications[0].title;
      const body = notifications.map((n) => n.body).filter(Boolean).join(", ");
      return { title, body, tag: "notification", url: "/" };
    }
  }
}
