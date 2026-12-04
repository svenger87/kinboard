import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/db/server";
import { sendPushToMultiple, isVapidConfigured, DatabaseSubscription } from "@/lib/push-sender";
import type { PushSubscription, NotificationPreferences } from "@/types/database";
import { dayKeyIn, isWeekdayTaskDue, recurrenceWeekdays } from "@/lib/todo-recurrence";
import { isScheduled, isTurnOpen, type TurnFields } from "@/lib/todo-turns";
import { getFamilyLocale } from "@/lib/family-locale";
import { getPushTranslator } from "@/lib/notifications/messages";
import { clockTime, inQuietHours } from "@/lib/notifications/delivery";
import { serverTimeZone } from "@/lib/family-time";
import { isValidTimeZone } from "@/lib/integration-event-input";

export const dynamic = "force-dynamic";

const CRON_SECRET = process.env.CRON_SECRET;

const RECURRENCE_DAYS: Record<string, number> = {
  daily: 1,
  weekly: 7,
  biweekly: 14,
  monthly: 30,
};

interface TodoRow extends TurnFields {
  id: string;
  family_id: string;
  title: string;
  completed: boolean;
  due_date: string | null;
  recurrence: string | null;
  last_completed: string | null;
  created_at: string | null;
}

function isTodoDue(todo: TodoRow, timeZone?: string | null): boolean {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  // Non-recurring: check due_date
  if (!todo.recurrence || todo.recurrence === "once") {
    if (!todo.due_date || todo.completed) return false;
    const dueDate = new Date(todo.due_date);
    return dueDate <= today;
  }

  // Taking turns or tracked (#341): due while the open day is not done.
  if (isScheduled(todo)) return isTurnOpen(todo, dayKeyIn(now, timeZone));

  // Picked weekdays: the shared rule, on the family's own calendar day. Not in
  // RECURRENCE_DAYS, so without this branch such a task never reminded at all.
  const weekdays = recurrenceWeekdays(todo.recurrence);
  if (weekdays) return isWeekdayTaskDue(todo, weekdays, now, timeZone);

  // Recurring: check if interval has elapsed since last_completed
  if (!todo.last_completed) return true;

  const lastCompleted = new Date(todo.last_completed);
  const intervalDays = RECURRENCE_DAYS[todo.recurrence] || 0;
  if (intervalDays === 0) return false;

  const daysSince = Math.floor((now.getTime() - lastCompleted.getTime()) / (1000 * 60 * 60 * 24));
  return daysSince >= intervalDays;
}

export async function POST(request: NextRequest) {
  // Validate cron secret
  if (!CRON_SECRET) {
    return NextResponse.json({ error: "Server misconfigured" }, { status: 500 });
  }

  const authHeader = request.headers.get("authorization");
  if (!authHeader || authHeader !== `Bearer ${CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!isVapidConfigured()) {
    return NextResponse.json({ error: "Push not configured" }, { status: 503 });
  }

  console.log("[todo-reminders] Starting daily reminder check");

  const supabase = createAdminClient();

  // Get all families that have active push subscriptions
  const { data: familySubs } = await supabase
    .from("push_subscriptions")
    .select("family_id")
    .eq("is_active", true);

  if (!familySubs || familySubs.length === 0) {
    return NextResponse.json({ processed: 0, sent: 0 });
  }

  const familyIdSet = new Set<string>();
  for (const s of familySubs as { family_id: string }[]) {
    familyIdSet.add(s.family_id);
  }
  const familyIds = Array.from(familyIdSet);

  let totalSent = 0;

  for (const familyId of familyIds) {
    // Fetch open todos for this family
    const { data: todosData } = await supabase
      .from("todos")
      .select("*")
      .eq("family_id", familyId)
      .eq("completed", false)
      // The service role sees the recycle bin too; a binned task is gone.
      .is("deleted_at", null);

    const todos = (todosData || []) as TodoRow[];

    // Also include recurring todos (they might have completed=false but need checking)
    const { data: recurringData } = await supabase
      .from("todos")
      .select("*")
      .eq("family_id", familyId)
      .neq("recurrence", "once")
      .not("recurrence", "is", null)
      .is("deleted_at", null);

    const recurringTodos = (recurringData || []) as TodoRow[];

    // Merge and deduplicate
    const allTodos = new Map<string, TodoRow>();
    for (const t of [...todos, ...recurringTodos]) {
      allTodos.set(t.id, t);
    }

    // "Today" for a picked-weekday task is the family's day: its timezone
    // setting when it has one (as the attention engine reads it), else the
    // server's own clock.
    const { data: timeZoneSetting } = await (supabase as any)
      .from("settings")
      .select("value")
      .eq("family_id", familyId)
      .eq("key", "timezone")
      .maybeSingle();
    const timeZone = typeof timeZoneSetting?.value === "string" ? timeZoneSetting.value : null;

    const dueTodos = Array.from(allTodos.values()).filter((todo) => isTodoDue(todo, timeZone));

    if (dueTodos.length === 0) continue;

    // Get subscriptions for this family
    const { data: subsData } = await supabase
      .from("push_subscriptions")
      .select("*")
      .eq("family_id", familyId)
      .eq("is_active", true);

    const subscriptions = (subsData || []) as PushSubscription[];
    if (subscriptions.length === 0) continue;

    // Check preferences
    const { data: prefsData } = await supabase
      .from("notification_preferences")
      .select("device_id, todo_reminders, quiet_hours_enabled, quiet_hours_start, quiet_hours_end")
      .eq("family_id", familyId);

    const preferences = (prefsData || []) as Pick<NotificationPreferences,
      "device_id" | "todo_reminders" | "quiet_hours_enabled" | "quiet_hours_start" | "quiet_hours_end"
    >[];

    const prefsMap = new Map(preferences.map((p) => [p.device_id, p]));

    // Quiet hours on the family's clock (lib/notifications/delivery.ts):
    // its timezone setting when valid, else the server's, as familyTimeZone.
    const quietZone = isValidTimeZone(timeZone) ? timeZone : serverTimeZone();
    const currentTime = clockTime(new Date(), quietZone);

    const eligible = subscriptions.filter((sub) => {
      const prefs = prefsMap.get(sub.device_id);
      if (!prefs) return true;

       
      if ((prefs as any).todo_reminders === false) return false;

      if (inQuietHours(prefs, currentTime)) return false;

      return true;
    });

    if (eligible.length === 0) continue;

    // In the family's language (RFC-015 §4.1); this was German for everyone.
    const tPush = getPushTranslator(await getFamilyLocale(familyId, supabase));
    const title = tPush("todoDueTitle", { count: dueTodos.length });

    const body = dueTodos.length <= 3
      ? dueTodos.map((t) => t.title).join(", ")
      : `${dueTodos.slice(0, 3).map((t) => t.title).join(", ")} ${tPush("moreSuffix", { count: dueTodos.length - 3 })}`;

    const result = await sendPushToMultiple(eligible as DatabaseSubscription[], {
      title,
      body,
      tag: `todo-reminder-${new Date().toISOString().slice(0, 10)}`,
      url: "/todos",
    });

    totalSent += result.sent;

    if (result.deactivated.length > 0) {
       
      await (supabase as any)
        .from("push_subscriptions")
        .update({ is_active: false })
        .in("id", result.deactivated);
    }
  }

  console.log(`[todo-reminders] Done. Sent ${totalSent} notifications across ${familyIds.length} families`);

  return NextResponse.json({
    processed: familyIds.length,
    sent: totalSent,
    timestamp: new Date().toISOString(),
  });
}
