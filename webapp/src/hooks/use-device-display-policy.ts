"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useFamilyStore } from "@/stores/family-store";
import { isPinRequired, relockSettings } from "@/lib/pin-session";
import type { StoredDisplayPolicy } from "@/lib/desktop-display-policy";
import { queryKeys } from "./use-supabase-queries";
import type { Device } from "@/types/database";

/**
 * Save a wall screen's display rules (RFC-025 §7.2), or null for the
 * defaults. PUT /api/devices/[id]/display checks the settings PIN and is the
 * only way to write them (the browser roles cannot write the column); the
 * change feed brings the new row to the screen itself, whose webapp hands it
 * to the desktop app.
 */
export function useSetDisplayPolicy() {
  const qc = useQueryClient();
  const familyId = useFamilyStore((s) => s.family?.id);
  return useMutation({
    mutationFn: async ({ id, policy }: { id: string; policy: StoredDisplayPolicy | null }) => {
      const r = await fetch(`/api/devices/${id}/display`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ display_policy: policy }),
      });
      if (!r.ok) {
        if (await isPinRequired(r)) {
          relockSettings();
          throw new Error("pin_required");
        }
        const body = (await r.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `display policy: ${r.status}`);
      }
      return ((await r.json()) as { device: Device }).device;
    },
    onSuccess: () => {
      if (!familyId) return;
      qc.invalidateQueries({ queryKey: queryKeys.devices(familyId) });
      // This screen's own row, which the desktop bridge reads.
      qc.invalidateQueries({ queryKey: ["layouts", familyId, "device"] });
    },
  });
}
