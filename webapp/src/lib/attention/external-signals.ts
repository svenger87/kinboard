import { createAdminClient } from "@/lib/db/server";
import { resolveOpenWeatherKey } from "@/lib/api-keys";
import { familyTimeZone } from "@/lib/family-time";
import { readFamilyWeather } from "@/lib/integration-weather";
import { SETTINGS_KEYS } from "@/lib/settings-keys";
import type { SignalHome, SignalWeather } from "./types";
import { jsonObject } from "@/lib/db/json";

/**
 * The two signals that come from outside Tiedenwerk.
 *
 * Kept apart from signals.ts on purpose. Everything there reads the family's
 * own database and is therefore fast, always available, and impossible to
 * misconfigure. These two cross the network to a third party, can be absent
 * entirely, and can be *slow* — which on a five-minute evaluation loop is the
 * dangerous one.
 *
 * Both return undefined rather than throwing, and both are bounded by a
 * timeout. Eight of the ten shipped rules use neither, so a household with no
 * weather key and no Home Assistant must lose nothing at all.
 */

/** Short. The evaluation runs on a schedule; nothing is waiting on the answer. */
const EXTERNAL_TIMEOUT_MS = 6000;

async function readSetting<T>(familyId: string, key: string): Promise<T | null> {
  try {
    const supabase = createAdminClient();
    const { data } = await supabase
      .from("settings")
      .select("value")
      .eq("family_id", familyId)
      .eq("key", key)
      .maybeSingle();
    return (data?.value ?? null) as T | null;
  } catch {
    return null;
  }
}

/**
 * The Home Assistant token is NOT in the `home_assistant` setting.
 *
 * That setting holds the url and the dashboards; the token lives in
 * `integration_secrets`, which is revoked from the browser roles and reachable
 * only with the service role. Reading the token from the settings row — the
 * obvious guess — returns undefined and produces an adapter that silently
 * never authenticates.
 */
async function readSecret(familyId: string, key: string, field: string): Promise<string | null> {
  try {
    const supabase = createAdminClient();
    const { data } = await supabase
      .from("integration_secrets")
      .select("value")
      .eq("family_id", familyId)
      .eq("key", key)
      .maybeSingle();
    const value = jsonObject(data?.value)?.[field];
    return typeof value === "string" && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/**
 * Today's chance of rain, from the same provider requests (and cache) as the
 * weather widget and the assistant's weather (lib/integration-weather.ts), so
 * the board and the widget cannot disagree about the weather.
 *
 * Asked directly with the family's key (its own from Settings, else the
 * server's), not through /api/weather/forecast over HTTP: that route answers
 * only a signed-in screen, and this runs on the server's schedule with no
 * session at all. Temperatures stay Celsius whatever the family shows.
 */
export async function fetchWeather(familyId: string): Promise<SignalWeather | undefined> {
  try {
    const result = await readFamilyWeather({
      setting: (key) => (key === SETTINGS_KEYS.weatherUnits ? Promise.resolve(null) : readSetting(familyId, key)),
      timeZone: () => familyTimeZone(familyId),
      apiKey: () => resolveOpenWeatherKey(familyId),
      fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS) }),
      now: () => new Date(),
    });
    if (result.status !== 200) return undefined;
    const today = result.body.daily[0];
    if (!today) return undefined;

    return {
      temperatureMin: numberOrNull(today.temp_min),
      temperatureMax: numberOrNull(today.temp_max),
      precipitationChance: numberOrNull(today.rain_chance_pct),
      condition: typeof today.condition === "string" ? today.condition : null,
    };
  } catch {
    return undefined;
  }
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Home Assistant's current states, narrowed to what a rule can use.
 *
 * A full /api/states on a real installation is hundreds of entities and a
 * megabyte of attributes; only the on/off ones are of any use to a rule about
 * doors and windows, and carrying the rest would be copied into every item's
 * evidence. Narrowed here rather than in the rule so the size is bounded
 * before it reaches memory.
 */
export async function fetchHome(familyId: string): Promise<SignalHome | undefined> {
  const settings = await readSetting<{ url?: string }>(familyId, "home_assistant");
  const url = settings?.url?.replace(/\/+$/, "");
  if (!url) return undefined;

  const token = await readSecret(familyId, "home_assistant", "access_token");
  if (!token) return undefined;

  try {
    const response = await fetch(`${url}/api/states`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
      cache: "no-store",
    });
    if (!response.ok) return undefined;

    const body = await response.json();
    if (!Array.isArray(body)) return undefined;

    const states: Record<string, string> = {};
    const deviceClasses: Record<string, string> = {};
    for (const entity of body) {
      const id = entity?.entity_id;
      if (typeof id !== "string") continue;
      if (!id.startsWith("binary_sensor.") && !id.startsWith("input_boolean.")) continue;
      if (typeof entity.state === "string") states[id] = entity.state;
      const deviceClass = entity?.attributes?.device_class;
      if (typeof deviceClass === "string") deviceClasses[id] = deviceClass;
    }
    return { states, deviceClasses };
  } catch {
    return undefined;
  }
}
