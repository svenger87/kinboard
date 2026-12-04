import { NextRequest, NextResponse } from "next/server";
import { google } from "googleapis";
import { resolveGoogleClient } from "@/lib/api-keys";
import { createAdminClient } from "@/lib/db/server";
import type { PersonMappingRule } from "@/lib/calendar-person-matcher";
import { getMergedSetting, splitSecrets, upsertSecrets } from "@/lib/integration-secrets";
import { reconcileGoogleCalendars } from "@/lib/google-calendar-reconcile";
import { syncGoogleCalendarEvents } from "@/lib/google-calendar-sync";

const CRON_SECRET = process.env.CRON_SECRET;

interface GoogleCalendarSettings {
  access_token: string;
  refresh_token?: string;
  expiry_date?: number;
  email?: string;
  enabled_calendars?: string[];
  mapping_rules?: PersonMappingRule[];
  last_sync?: string;
  auto_sync?: boolean;
  last_auto_sync?: string;
  auto_sync_error?: string | null;
  needs_reauth?: boolean;
}

// An OAuth refresh that fails with `invalid_grant` means the refresh token is
// dead (consent revoked, password changed, token expired after long disuse).
// That's unrecoverable without the user reconnecting — distinct from a
// transient network blip, which we must NOT flag as needs-reauth.
function isInvalidGrant(e: unknown): boolean {
  const err = e as { response?: { data?: { error?: string } }; message?: string };
  return err?.response?.data?.error === "invalid_grant" || (err?.message?.includes("invalid_grant") ?? false);
}

interface SyncResult {
  familyId: string;
  success: boolean;
  synced?: number;
  created?: number;
  updated?: number;
  unchanged?: number;
  deleted?: number;
  error?: string;
}

// Sync a single family's Google Calendar
async function syncFamilyCalendar(familyId: string): Promise<SyncResult> {
  const supabase = createAdminClient();

  // Get settings (with real tokens merged in) for this family
  const settings = await getMergedSetting<GoogleCalendarSettings>(familyId, "google_calendar");

  if (!settings) {
    return { familyId, success: false, error: "No Google Calendar settings" };
  }

  if (!settings?.access_token) {
    return { familyId, success: false, error: "No access token" };
  }

  const enabledCalendars = settings.enabled_calendars || [];
  const mappingRules = settings.mapping_rules || [];

  // Before anything else, and before the early return below: a family that
  // unticked its last calendar is exactly the one with events to remove. This
  // is also what cleans up rows left behind before unticking did anything.
  let reconciled;
  try {
    reconciled = await reconcileGoogleCalendars(supabase, familyId, settings.enabled_calendars);
  } catch (reconcileError) {
    console.error(`[google-sync-cron] Error reconciling calendars for family ${familyId}:`, reconcileError);
    return { familyId, success: false, error: "Could not reconcile unticked calendars" };
  }

  if (enabledCalendars.length === 0) {
    return { familyId, success: true, synced: 0, created: 0, updated: 0, deleted: reconciled.deletedEvents };
  }

  // Create OAuth client
  const client = await resolveGoogleClient(familyId);
  const oauth2Client = new google.auth.OAuth2(
    // The family's own OAuth client from Settings, else the server's
    // (lib/api-keys.ts); none at all behaves as before, until a refresh.
    client?.clientId,
    client?.clientSecret,
  );

  oauth2Client.setCredentials({
    access_token: settings.access_token,
    refresh_token: settings.refresh_token,
    expiry_date: settings.expiry_date,
  });

  // Token refresh if needed
  if (settings.expiry_date && Date.now() >= settings.expiry_date - 60000) {
    try {
      const { credentials: newTokens } = await oauth2Client.refreshAccessToken();

      await upsertSecrets(familyId, "google_calendar", {
        access_token: newTokens.access_token,
        ...(newTokens.refresh_token ? { refresh_token: newTokens.refresh_token } : {}),
      });

      const { publicValue: refreshedPublicValue } = splitSecrets("google_calendar", {
        ...settings,
        expiry_date: newTokens.expiry_date,
      });

      await (supabase as any)
        .from("settings")
        .update({
          value: refreshedPublicValue,
          updated_at: new Date().toISOString(),
        })
        .eq("family_id", familyId)
        .eq("key", "google_calendar");

      oauth2Client.setCredentials(newTokens);
    } catch (refreshError) {
      console.error(`[google-sync-cron] Token refresh failed for family ${familyId}:`, refreshError);
      const invalidGrant = isInvalidGrant(refreshError);

      const { publicValue: refreshFailedPublicValue } = splitSecrets("google_calendar", {
        ...settings,
        last_auto_sync: new Date().toISOString(),
        auto_sync_error: "Token refresh failed",
        // Only flag reconnect on a definitively-dead token, not a blip.
        needs_reauth: invalidGrant ? true : (settings.needs_reauth ?? false),
      });

      await (supabase as any)
        .from("settings")
        .update({
          value: refreshFailedPublicValue,
          updated_at: new Date().toISOString(),
        })
        .eq("family_id", familyId)
        .eq("key", "google_calendar");
      return { familyId, success: false, error: "Token refresh failed" };
    }
  }

  try {
    const calendar = google.calendar({ version: "v3", auth: oauth2Client });

    // Shared with the "Sync now" button (lib/google-calendar-sync.ts), so the
    // two can't drift apart again.
    const result = await syncGoogleCalendarEvents({
      supabase,
      calendar,
      familyId,
      enabledCalendars,
      mappingRules,
      logTag: "google-sync-cron",
    });

    // Update timestamps
    const { publicValue: syncedPublicValue } = splitSecrets("google_calendar", {
      ...settings,
      last_sync: new Date().toISOString(),
      last_auto_sync: new Date().toISOString(),
      auto_sync_error: null,
      needs_reauth: false,
    });

    await (supabase as any)
      .from("settings")
      .update({
        value: syncedPublicValue,
        updated_at: new Date().toISOString(),
      })
      .eq("family_id", familyId)
      .eq("key", "google_calendar");

    return {
      familyId,
      success: true,
      synced: result.synced,
      created: result.created,
      updated: result.updated,
      unchanged: result.unchanged,
      deleted: reconciled.deletedEvents + result.deleted,
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : "Unknown error";
    console.error(`[google-sync-cron] Sync error for family ${familyId}:`, err);

    // Store error in settings
    const { publicValue: errorPublicValue } = splitSecrets("google_calendar", {
      ...settings,
      last_auto_sync: new Date().toISOString(),
      auto_sync_error: errorMessage,
    });

    await (supabase as any)
      .from("settings")
      .update({
        value: errorPublicValue,
        updated_at: new Date().toISOString(),
      })
      .eq("family_id", familyId)
      .eq("key", "google_calendar");

    return { familyId, success: false, error: errorMessage };
  }
}

// POST: Batch sync all families with auto_sync enabled
export async function POST(request: NextRequest) {
  // Validate cron secret
  if (!CRON_SECRET) {
    console.error("[google-sync-cron] CRON_SECRET not configured");
    return NextResponse.json({ error: "Server misconfigured" }, { status: 500 });
  }

  const authHeader = request.headers.get("authorization");
  if (!authHeader || authHeader !== `Bearer ${CRON_SECRET}`) {
    console.warn("[google-sync-cron] Unauthorized access attempt");
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  console.log("[google-sync-cron] Starting batch sync");

  const supabase = createAdminClient();

  // Get all families with auto_sync enabled
   
  const { data: settingsRows, error } = await (supabase as any)
    .from("settings")
    .select("family_id, value")
    .eq("key", "google_calendar");

  if (error) {
    console.error("[google-sync-cron] Error fetching settings:", error);
    return NextResponse.json({ error: "Database error" }, { status: 500 });
  }

  // Filter to only families with auto_sync enabled. Tokens now live in
  // integration_secrets, not this settings value, so the actual
  // access-token presence check happens per-family in syncFamilyCalendar
  // (via getMergedSetting) — families with no stored token still show up
  // here but fail fast there with "No access token".
  const familiesToSync = (settingsRows || []).filter((row: { value: GoogleCalendarSettings }) => {
    const settings = row.value as GoogleCalendarSettings;
    return settings?.auto_sync === true;
  });

  console.log(`[google-sync-cron] Found ${familiesToSync.length} families with auto_sync enabled`);

  if (familiesToSync.length === 0) {
    return NextResponse.json({
      processed: 0,
      succeeded: 0,
      failed: 0,
      message: "No families with auto_sync enabled",
      timestamp: new Date().toISOString(),
    });
  }

  // Process each family independently
  const results = await Promise.allSettled(
    familiesToSync.map((row: { family_id: string }) => syncFamilyCalendar(row.family_id))
  );

  const succeeded = results.filter(
    (r) => r.status === "fulfilled" && r.value.success
  ).length;
  const failed = results.filter(
    (r) => r.status === "rejected" || (r.status === "fulfilled" && !r.value.success)
  ).length;

  // Log individual results
  results.forEach((result, index) => {
    const familyId = familiesToSync[index].family_id;
    if (result.status === "fulfilled") {
      if (result.value.success) {
        console.log(`[google-sync-cron] Family ${familyId}: synced=${result.value.synced}, created=${result.value.created}, updated=${result.value.updated}, unchanged=${result.value.unchanged ?? 0}, deleted=${result.value.deleted}`);
      } else {
        console.error(`[google-sync-cron] Family ${familyId}: failed - ${result.value.error}`);
      }
    } else {
      console.error(`[google-sync-cron] Family ${familyId}: rejected - ${result.reason}`);
    }
  });

  console.log(`[google-sync-cron] Batch sync complete: ${succeeded} succeeded, ${failed} failed`);

  return NextResponse.json({
    processed: familiesToSync.length,
    succeeded,
    failed,
    timestamp: new Date().toISOString(),
  });
}
