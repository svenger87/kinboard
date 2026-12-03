/**
 * Which smart home a family uses — RFC-013 §5. Server-only.
 *
 * One provider per family, from the `home_provider` setting; absent (every
 * family before RFC-013) means Home Assistant. A read that fails throws: a
 * caller deciding where to send a command, or which provider a new
 * catalogue row belongs to, must not guess.
 */

import { createAdminClient } from "@/lib/db/server";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import { homeProviderFromSetting, type HomeProviderId } from "@/lib/home/provider";

export async function readHomeProvider(familyId: string): Promise<HomeProviderId> {
  const supabase = createAdminClient();
  const { data, error } = await (supabase as any)
    .from("settings")
    .select("value")
    .eq("family_id", familyId)
    .eq("key", SETTINGS_KEYS.homeProvider)
    .maybeSingle();
  if (error) throw new Error("The home provider setting could not be read");
  return homeProviderFromSetting(data?.value);
}
