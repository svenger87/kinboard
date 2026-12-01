/**
 * A device's desktop row in push_subscriptions (lib/notifications/desktop.ts):
 * read, switched on, switched off. Always for the session's own device and
 * family; the routes never take either from the request.
 */
import type { DbClient } from "@/lib/db/postgrest";
import { desktopEndpoint } from "./desktop";

// The admin client is untyped for these writes, as in api/notifications/subscribe.
type Db = any;

export async function desktopTargetActive(db: DbClient, familyId: string, deviceId: string): Promise<boolean> {
  const { data, error } = await (db as Db)
    .from("push_subscriptions")
    .select("id")
    .eq("family_id", familyId)
    .eq("device_id", deviceId)
    .eq("endpoint", desktopEndpoint(deviceId))
    .eq("is_active", true)
    .limit(1);
  if (error) throw new Error(`desktop target read failed: ${error.message ?? error}`);
  return Array.isArray(data) && data.length > 0;
}

/**
 * On: the device's desktop row, active, and the device's other rows off --
 * one delivery per device (api/notifications/subscribe does the same the
 * other way round). Default preferences as a first browser subscription gets
 * them, so the event switches in Settings have a row to change.
 */
export async function enableDesktopTarget(db: DbClient, familyId: string, deviceId: string, userAgent: string | null) {
  const endpoint = desktopEndpoint(deviceId);
  const now = new Date().toISOString();
  const { error: offError } = await (db as Db)
    .from("push_subscriptions")
    .update({ is_active: false, updated_at: now })
    .eq("device_id", deviceId)
    .eq("family_id", familyId)
    .neq("endpoint", endpoint);
  if (offError) throw new Error(`switching other rows off failed: ${offError.message ?? offError}`);

  const { error } = await (db as Db).from("push_subscriptions").upsert(
    {
      device_id: deviceId,
      family_id: familyId,
      endpoint,
      // No push service, so no keys; the columns are NOT NULL.
      p256dh_key: "",
      auth_key: "",
      user_agent: userAgent ? userAgent.slice(0, 500) : "Tiedenwerk desktop app",
      is_active: true,
      vapid_key_fingerprint: null,
      vapid_key_retired_at: null,
      updated_at: now,
    },
    { onConflict: "endpoint" },
  );
  if (error) throw new Error(`desktop target write failed: ${error.message ?? error}`);

  await (db as Db)
    .from("notification_preferences")
    .upsert(
      { family_id: familyId, device_id: deviceId, shopping_collaborative: true, shopping_reminders: true },
      { onConflict: "family_id,device_id", ignoreDuplicates: true },
    );
}

export async function disableDesktopTarget(db: DbClient, familyId: string, deviceId: string) {
  const { error } = await (db as Db)
    .from("push_subscriptions")
    .update({ is_active: false, updated_at: new Date().toISOString() })
    .eq("family_id", familyId)
    .eq("device_id", deviceId)
    .eq("endpoint", desktopEndpoint(deviceId));
  if (error) throw new Error(`desktop target write failed: ${error.message ?? error}`);
}
