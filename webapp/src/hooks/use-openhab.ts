import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useFamilyStore } from "@/stores/family-store";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { isPinRequired, relockSettings } from "@/lib/pin-session";
import { homeProviderFromSetting, type HomeProviderId } from "@/lib/home/provider";
import type { OpenhabSettings } from "@/types/openhab";
import { useHomeAssistantStatus } from "./use-home-assistant";

/**
 * openHAB as the family's smart home — RFC-013 §5, §6.3.
 *
 * The same shape as the Home Assistant hooks: the setting is read through
 * /api/settings (secrets come back as the sentinel), the connection is tested
 * by the server (/api/openhab), and saving needs the settings PIN.
 */

export interface OpenhabTestAnswer {
  connected: true;
  version: string;
  items: number;
  open_without_credentials: boolean;
}

/** The kinds of failure /api/openhab names; anything else is "unreachable". */
export type OpenhabTestError = "bad_url" | "no_credentials" | "unreachable" | "unauthorized" | "not_openhab";

export class OpenhabTestFailure extends Error {
  constructor(readonly kind: OpenhabTestError) {
    super(kind);
    this.name = "OpenhabTestFailure";
  }
}

async function readTestAnswer(response: Response): Promise<OpenhabTestAnswer> {
  const body = (await response.json().catch(() => null)) as (OpenhabTestAnswer & { error?: string }) | null;
  if (!response.ok || !body?.connected) {
    const kind = body?.error;
    throw new OpenhabTestFailure(
      kind === "bad_url" || kind === "no_credentials" || kind === "unauthorized" || kind === "not_openhab"
        ? kind
        : "unreachable",
    );
  }
  return body;
}

export function useOpenhabStatus() {
  const { family } = useFamilyStore();
  return useQuery({
    queryKey: ["openhab-status", family?.id],
    queryFn: async (): Promise<OpenhabSettings | null> => {
      if (!family?.id) return null;
      const response = await fetch(`/api/settings?family_id=${family.id}&key=${SETTINGS_KEYS.openhab}`);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error("Failed to fetch openHAB status");
      const data = await response.json();
      return (data?.value as OpenhabSettings | null) ?? null;
    },
    enabled: !!family?.id,
    retry: false,
    staleTime: 30000,
  });
}

/** Configured, not answering: an address and a stored credential. */
export function openhabConfigured(settings: OpenhabSettings | null | undefined): boolean {
  return Boolean(settings?.url && (settings.api_token || (settings.username && settings.password)));
}

/** The stored connection, tested by the server. Runs only while one is configured. */
export function useOpenhabConnectionCheck(enabled: boolean) {
  const { family } = useFamilyStore();
  return useQuery<OpenhabTestAnswer, OpenhabTestFailure>({
    queryKey: ["openhab-connection-check", family?.id],
    queryFn: async () => readTestAnswer(await fetch(`/api/openhab?family_id=${family!.id}`)),
    enabled: enabled && !!family?.id,
    retry: false,
    staleTime: 60000,
  });
}

/** Test an address and credential before saving them. */
export function useTestOpenhabConnection() {
  return useMutation<OpenhabTestAnswer, OpenhabTestFailure, OpenhabSettings>({
    mutationFn: async (settings) =>
      readTestAnswer(
        await fetch("/api/openhab", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(settings),
        }),
      ),
  });
}

export function useSaveOpenhabSettings() {
  const queryClient = useQueryClient();
  const { family } = useFamilyStore();
  return useMutation({
    mutationFn: async (settings: OpenhabSettings) => {
      if (!family?.id) throw new Error("No family");
      const response = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ family_id: family.id, key: SETTINGS_KEYS.openhab, value: settings }),
      });
      if (!response.ok) {
        if (await isPinRequired(response)) {
          relockSettings();
          throw new Error("pin_required");
        }
        throw new Error("Failed to save openHAB settings");
      }
      return response.json();
    },
    onSuccess: async () => {
      queryClient.invalidateQueries({ queryKey: ["openhab-connection-check", family?.id] });
      await queryClient.invalidateQueries({ queryKey: ["openhab-status", family?.id] });
    },
  });
}

export function useDisconnectOpenhab() {
  const queryClient = useQueryClient();
  const { family } = useFamilyStore();
  return useMutation({
    mutationFn: async () => {
      if (!family?.id) throw new Error("No family");
      const response = await fetch("/api/settings", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ family_id: family.id, key: SETTINGS_KEYS.openhab }),
      });
      if (!response.ok) {
        if (await isPinRequired(response)) {
          relockSettings();
          throw new Error("pin_required");
        }
        throw new Error("Failed to disconnect");
      }
      return response.json();
    },
    onSuccess: async () => {
      queryClient.removeQueries({ queryKey: ["openhab-connection-check", family?.id] });
      await queryClient.invalidateQueries({ queryKey: ["openhab-status", family?.id] });
    },
  });
}

/** The family's `home_provider` setting: "ha" when absent. */
export function useHomeProviderSetting() {
  const { family } = useFamilyStore();
  return useQuery({
    queryKey: ["home-provider", family?.id],
    queryFn: async (): Promise<HomeProviderId> => {
      if (!family?.id) return "ha";
      const response = await fetch(`/api/settings?family_id=${family.id}&key=${SETTINGS_KEYS.homeProvider}`);
      if (response.status === 404) return "ha";
      if (!response.ok) throw new Error("Failed to fetch the home provider");
      const data = await response.json();
      return homeProviderFromSetting(data?.value);
    },
    enabled: !!family?.id,
    retry: false,
    staleTime: 30000,
  });
}

export function useSetHomeProvider() {
  const queryClient = useQueryClient();
  const { family } = useFamilyStore();
  return useMutation({
    mutationFn: async (provider: HomeProviderId) => {
      if (!family?.id) throw new Error("No family");
      const response = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ family_id: family.id, key: SETTINGS_KEYS.homeProvider, value: provider }),
      });
      if (!response.ok) {
        if (await isPinRequired(response)) {
          relockSettings();
          throw new Error("pin_required");
        }
        throw new Error("Failed to save the home provider");
      }
      return response.json();
    },
    onSuccess: async () => {
      // Every device read and the catalogue's states follow the provider.
      queryClient.invalidateQueries({ queryKey: ["home-assistant-entity-states", family?.id] });
      queryClient.invalidateQueries({ queryKey: ["home-assistant-entities", family?.id] });
      await queryClient.invalidateQueries({ queryKey: ["home-provider", family?.id] });
    },
  });
}

/**
 * Which smart home drives this family's screens, and whether it is set up.
 * For a family without a `home_provider` setting — every family before
 * RFC-013 — this is exactly the old Home Assistant check.
 */
export function useHomeProvider(): {
  provider: HomeProviderId;
  connected: boolean;
  isPending: boolean;
  isError: boolean;
} {
  const providerQuery = useHomeProviderSetting();
  const ha = useHomeAssistantStatus();
  const openhab = useOpenhabStatus();
  const provider = providerQuery.data ?? "ha";
  const active = provider === "openhab" ? openhab : ha;
  const connected =
    provider === "openhab"
      ? openhabConfigured(openhab.data)
      : Boolean(ha.data?.url && ha.data?.access_token);
  return {
    provider,
    connected,
    isPending: providerQuery.isPending || active.isPending,
    isError: providerQuery.isError || active.isError,
  };
}
