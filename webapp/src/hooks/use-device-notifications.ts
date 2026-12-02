"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/db/client";
import { useFamilyStore } from "@/stores/family-store";
import { AREA_LIST_LIMIT, unreadCount, type AreaNotification } from "@/lib/notifications/area";

/**
 * This device's notifications (RFC-026): what the pipeline sent it in the
 * last 14 days, newest first. Read straight from /rest/v1 with the device's
 * token, whose row-level security returns this device's rows and no other's
 * (migrations/104_device_notifications.sql); the device filter below says
 * the same for readability, it is not what protects them. The change feed
 * refetches it when a row of the family changes (use-realtime.ts); the
 * interval is the backstop for a dropped event.
 */
export const deviceNotificationsKey = (familyId: string, deviceId: string) =>
  ["device-notifications", familyId, deviceId] as const;

const EMPTY: AreaNotification[] = [];

export function useDeviceNotifications() {
  const { family, device } = useFamilyStore();
  const familyId = family?.id ?? "";
  const deviceId = device?.id ?? "";
  const query = useQuery({
    queryKey: deviceNotificationsKey(familyId, deviceId),
    enabled: !!familyId && !!deviceId,
    queryFn: async (): Promise<AreaNotification[]> => {
      const { data, error } = await createClient()
        .from("device_notifications")
        .select("id, title, body, url, tag, created_at, read_at")
        .eq("device_id", deviceId)
        .order("created_at", { ascending: false })
        .limit(AREA_LIST_LIMIT);
      if (error) throw error;
      return (data ?? []) as AreaNotification[];
    },
    refetchInterval: 60_000,
  });
  const rows = query.data ?? EMPTY;
  return { ...query, rows, unread: unreadCount(rows) };
}

/** Marks one notification read, or all of this device's (`id` null). */
export function useMarkNotificationsRead() {
  const qc = useQueryClient();
  const { family, device } = useFamilyStore();
  const familyId = family?.id ?? "";
  const deviceId = device?.id ?? "";
  const key = deviceNotificationsKey(familyId, deviceId);
  return useMutation({
    mutationFn: async (id: string | null) => {
      const now = new Date().toISOString();
      let q = createClient().from("device_notifications").update({ read_at: now }).eq("device_id", deviceId).is("read_at", null);
      if (id) q = q.eq("id", id);
      const { error } = await q;
      if (error) throw error;
      return now;
    },
    // Read at once on the screen; the refetch afterwards brings the truth.
    onMutate: (id) => {
      const now = new Date().toISOString();
      qc.setQueryData<AreaNotification[]>(key, (old) =>
        old?.map((r) => (!r.read_at && (id === null || r.id === id) ? { ...r, read_at: now } : r)),
      );
    },
    onSettled: () => qc.invalidateQueries({ queryKey: key }),
  });
}

/**
 * Whether this device gets notifications at all: an active web push or
 * desktop row in push_subscriptions. Off, the area says how to switch them
 * on instead of looking empty for no reason.
 */
export function useDeviceNotificationsOn() {
  const { family, device } = useFamilyStore();
  const familyId = family?.id ?? "";
  const deviceId = device?.id ?? "";
  return useQuery({
    queryKey: ["push-subscriptions", familyId, "device-on", deviceId],
    enabled: !!familyId && !!deviceId,
    queryFn: async (): Promise<boolean> => {
      const { data, error } = await createClient()
        .from("push_subscriptions")
        .select("id")
        .eq("device_id", deviceId)
        .eq("is_active", true)
        .limit(1);
      if (error) throw error;
      return (data ?? []).length > 0;
    },
    staleTime: 60_000,
  });
}
