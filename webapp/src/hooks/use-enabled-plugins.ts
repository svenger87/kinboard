import { useSetting, useUpdateSetting } from "./use-supabase-queries";
import { SETTINGS_KEYS } from "@/lib/settings-keys";

export type EnabledPluginsMap = Record<string, boolean>;

const SETTING_KEY = SETTINGS_KEYS.enabledPlugins;

// Plugins are enabled by default unless their manifest opts out
// (SurfacePlugin.defaultEnabled). The "missing key means the manifest
// default" rule lets new plugins ship enabled-by-default and keeps
// existing families (whose enabled_plugins blob predates a new
// plugin's id) from silently changing state when a plugin appears.
const DEFAULT_ENABLED_PLUGINS: EnabledPluginsMap = {};

export function useEnabledPlugins() {
  return useSetting<EnabledPluginsMap>(SETTING_KEY, DEFAULT_ENABLED_PLUGINS);
}

export function useUpdateEnabledPlugins() {
  return useUpdateSetting<EnabledPluginsMap>();
}

/**
 * The one resolution rule, shared by every reader of the blob: a saved
 * choice wins; until one exists, the plugin manifest's default decides
 * (`defaultEnabled`, itself defaulting to true). Callers that hold the
 * manifest pass its default in; the manifest cannot be imported here
 * (the registry's widgets import this file — the cycle would close).
 */
export function isPluginEnabled(
  map: EnabledPluginsMap | null | undefined,
  pluginId: string,
  defaultEnabled = true,
): boolean {
  if (!map) return defaultEnabled;
  return map[pluginId] ?? defaultEnabled;
}

/**
 * Whether a specific plugin is enabled for the current family.
 * Returns true if:
 *  - the plugin's id is missing from the saved blob and its manifest
 *    does not opt out (default-on)
 *  - the plugin's id is present and set to true
 * Returns false when explicitly set to false, or when the id is
 * missing and the manifest ships the plugin disabled (opt-in).
 *
 * While the underlying useSetting query is loading, returns the
 * manifest's default, so nothing flashes on a fresh page load: a
 * default-on plugin stays shown (as before), and an opt-in plugin such
 * as Games stays hidden instead of appearing for a moment and vanishing.
 */
export function useIsPluginEnabled(pluginId: string, defaultEnabled = true): boolean {
  const { data: enabledPlugins, isPending } = useEnabledPlugins();
  if (isPending) return defaultEnabled;
  return isPluginEnabled(enabledPlugins, pluginId, defaultEnabled);
}
