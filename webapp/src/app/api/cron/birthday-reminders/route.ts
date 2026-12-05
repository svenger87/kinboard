import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/db/server";
import { requireCronAuth } from "@/lib/cron-auth";
import { familyDateKey, familyReminderSlot, familyTimeZone } from "@/lib/family-time";

export const dynamic = "force-dynamic";

interface BirthdayRow {
  id: string;
  family_id: string;
  name: string;
  date: string; // Postgres DATE, serialized as "YYYY-MM-DD"
  notify_days_before: number | null;
}

interface HouseholdDate {
  year: number;
  month: number; // 1-12
  day: number;
}

/** The family's clock hour a birthday reminder is meant for. */
const SEND_HOUR = 7;

function householdDate(day: string): HouseholdDate {
  const [year, month, date] = day.split("-").map(Number);
  return { year, month, day: date };
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * Resolve a birthday's (month, day) to the actual (month, day) to look for
 * in a given year — Feb-29 birthdays roll to Mar-1 on non-leap years so the
 * reminder still fires annually instead of silently skipping 3 years out of
 * 4 (matches how most calendar apps handle leap-day anniversaries).
 */
function resolveOccurrence(month: number, day: number, year: number): { month: number; day: number } {
  if (month === 2 && day === 29 && !isLeapYear(year)) {
    return { month: 3, day: 1 };
  }
  return { month, day };
}

/** Days from `today` to the next occurrence of (month, day), 0 = today. */
function daysUntilNextOccurrence(month: number, day: number, today: HouseholdDate): number {
  const todayUtc = Date.UTC(today.year, today.month - 1, today.day);

  const thisYear = resolveOccurrence(month, day, today.year);
  let occurrenceUtc = Date.UTC(today.year, thisYear.month - 1, thisYear.day);

  if (occurrenceUtc < todayUtc) {
    const nextYear = resolveOccurrence(month, day, today.year + 1);
    occurrenceUtc = Date.UTC(today.year + 1, nextYear.month - 1, nextYear.day);
  }

  return Math.round((occurrenceUtc - todayUtc) / (1000 * 60 * 60 * 24));
}

/**
 * POST /api/cron/birthday-reminders
 * Runs once daily (07:00 UTC, lib/schedule/jobs.ts). For every saved
 * birthday, checks whether the family's day (familyReminderSlot: the day
 * whose 07:00 on the family's clock is next, in the family's time zone) is
 * exactly `notify_days_before` days ahead of this year's (or next year's, if
 * already passed) occurrence and enqueues a row into scheduled_notifications
 * for 07:00 that day, or now if that has passed. process-notifications then
 * delivers it, honoring quiet hours and the per-device birthday_reminders
 * preference.
 *
 * Idempotent — skips a birthday if a reminder for it is already queued for
 * that family day, regardless of processed state (guards against a manual
 * re-trigger double-firing even after the row was already delivered; the
 * following year's match is a separate calendar day so it isn't blocked).
 */
export async function POST(request: NextRequest) {
  const denied = await requireCronAuth(request);
  if (denied) return denied;

  const supabase = createAdminClient();
  const now = new Date();
  // Each family's own zone (Settings → Language), else the server's.
  const zones = new Map<string, Promise<string>>();
  const zoneOf = (familyId: string) => {
    let zone = zones.get(familyId);
    if (!zone) zones.set(familyId, (zone = familyTimeZone(familyId, supabase)));
    return zone;
  };

  const { data: birthdaysData, error: birthdaysError } = await supabase
    .from("birthdays")
    .select("id, family_id, name, date, notify_days_before")
    // The service role sees the recycle bin too; a binned birthday is gone.
    .is("deleted_at", null);

  if (birthdaysError) {
    console.error("[birthday-reminders] Error fetching birthdays:", birthdaysError);
    return NextResponse.json({ error: "Failed to fetch birthdays" }, { status: 500 });
  }

  const birthdays = (birthdaysData || []) as BirthdayRow[];

  if (birthdays.length === 0) {
    return NextResponse.json({ scheduled: 0, skipped: 0 });
  }

  let totalScheduled = 0;
  let totalSkipped = 0;

  for (const birthday of birthdays) {
    const notifyDaysBefore = birthday.notify_days_before ?? 7;
    const [, monthStr, dayStr] = birthday.date.split("-");
    const month = Number(monthStr);
    const day = Number(dayStr);

    if (!month || !day) {
      console.error(`[birthday-reminders] Unparseable date for birthday ${birthday.id}: ${birthday.date}`);
      continue;
    }

    const timeZone = await zoneOf(birthday.family_id);
    const slot = familyReminderSlot(now, timeZone, SEND_HOUR);
    const daysUntil = daysUntilNextOccurrence(month, day, householdDate(slot.day));
    if (daysUntil !== notifyDaysBefore) {
      continue;
    }

    // Dedup: skip if a reminder for this birthday is already queued for
    // this family day, regardless of processed state — a manual re-run/restart after
    // today's row was already processed must not double-send. A previous
    // year's row falls on a different calendar day so it never blocks this
    // year's reminder.
    const { data: existingRows } = await supabase
      .from("scheduled_notifications")
      .select("id, scheduled_for")
      .eq("notification_type", "birthday_reminder")
      .eq("related_entity_id", birthday.id);

    const alreadyScheduledToday = (existingRows || []).some(
      (row) => familyDateKey(new Date(row.scheduled_for), timeZone) === slot.day,
    );

    if (alreadyScheduledToday) {
      totalSkipped++;
      continue;
    }

    const { error: insertError } = await supabase
      .from("scheduled_notifications")
      .insert({
        family_id: birthday.family_id,
        notification_type: "birthday_reminder",
        scheduled_for: slot.at.toISOString(),
        title: birthday.name,
        body: null,
        data: {
          birthday_id: birthday.id,
          name: birthday.name,
          days_until: String(daysUntil),
        },
        related_entity_type: "birthday",
        related_entity_id: birthday.id,
      });

    if (insertError) {
      console.error(`[birthday-reminders] Insert failed for birthday ${birthday.id}:`, insertError);
      continue;
    }

    totalScheduled++;
  }

  console.log(`[birthday-reminders] Done. Scheduled ${totalScheduled}, skipped ${totalSkipped} (already queued)`);

  return NextResponse.json({
    scheduled: totalScheduled,
    skipped: totalSkipped,
    timestamp: new Date().toISOString(),
  });
}
