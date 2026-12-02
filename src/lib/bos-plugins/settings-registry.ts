import type { SettingsPanelRegistration } from "./types";

const KEY = "__bos_plugin_settings__" as const;

/** The config namespace an item's settings are stored under — the panel's
 *  fields in Settings, the SDK's readConfig/patchConfig, and Settings → Voice
 *  for the item's engine all name it this way. */
export function pluginNamespace(pluginId: string): string {
  return `plugin:${pluginId}`;
}

function getRegistry(): Map<string, SettingsPanelRegistration> {
  const g = globalThis as Record<string, unknown>;
  if (!g[KEY]) g[KEY] = new Map<string, SettingsPanelRegistration>();
  return g[KEY] as Map<string, SettingsPanelRegistration>;
}

/** Why a panel's declarations cannot work, or null — refused where it
 *  arrives, by name (070 FR-020: a `resets` naming no field of the panel
 *  would clear nothing, silently). */
function panelRefusal(entry: SettingsPanelRegistration): string | null {
  const properties = (entry.configSchema as { properties?: Record<string, { resets?: unknown }> }).properties ?? {};
  for (const [key, def] of Object.entries(properties)) {
    if (def?.resets === undefined) continue;
    if (!Array.isArray(def.resets) || !def.resets.every((f) => typeof f === "string")) return `"${key}": resets must be a list of field names`;
    for (const field of def.resets) {
      if (!(field in properties) || field === key) return `"${key}": resets names "${field}", which is not a field of this panel`;
    }
  }
  return null;
}

export function registerSettingsPanel(entry: SettingsPanelRegistration): void {
  const why = panelRefusal(entry);
  if (why) throw new Error(`the settings panel of "${entry.pluginId}" cannot be registered: ${why}`);
  getRegistry().set(entry.pluginId, entry);
}

export function unregisterSettingsPanel(pluginId: string): void {
  getRegistry().delete(pluginId);
}

export function getSettingsPanel(pluginId: string): SettingsPanelRegistration | undefined {
  return getRegistry().get(pluginId);
}

export function listSettingsPanels(): SettingsPanelRegistration[] {
  return [...getRegistry().values()];
}
