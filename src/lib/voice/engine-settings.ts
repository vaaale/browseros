import "server-only";
import { BOS_OWNER, loadedPlugins, ownerOfRegistration } from "@/lib/bos-plugins/ledger";
import { getSettingsPanel, pluginNamespace } from "@/lib/bos-plugins/settings-registry";
import { getVoiceEngine } from "./engine-registry";

/** Where a voice engine's settings live, for Settings → Voice to draw them
 *  beside the engine: the settings panel of the item that registered it.
 *
 *  An item has at most one panel, under its own id (the SDK refuses any other),
 *  so the engine's owner names it without the engine declaring anything.
 *  Undefined for BOS's built-in engines — the tab draws theirs itself — and for
 *  an item that registered no panel. */
export function engineSettingsNamespace(engineId: string): string | undefined {
  const owner = ownerOfRegistration("voice engine", engineId);
  if (!owner || owner === BOS_OWNER) return undefined;
  return getSettingsPanel(owner) ? pluginNamespace(owner) : undefined;
}

/** Is Settings → Voice the ONLY page of this item's settings panel (066
 *  FR-020, design ADR-14)? Yes when the item registered at least one voice
 *  engine and none of them is an audio sink (declares `playAudio`): Voice
 *  draws the panel beside its engine, so a tab of its own would be a second
 *  copy of the same settings. A sink (live-avatar) keeps its tab — it works
 *  whatever engine is selected, and Voice draws only the selected engine's
 *  panel. Read from the live registries on every call, so an item that
 *  registers a sink later gets its tab back. */
export function voiceDrawsPanel(itemId: string): boolean {
  const engines = [...(loadedPlugins().get(itemId)?.registrations.voiceEngines ?? [])].map((id) => getVoiceEngine(id));
  const live = engines.filter((e) => e !== undefined);
  return live.length > 0 && live.every((e) => !e.playAudio);
}
