import "server-only";
import type { BosPluginManifest, BosPluginModule } from "./types";
import { unregisterRoutes } from "./route-registry";
import { unregisterSettingsPanel } from "./settings-registry";
import { unregisterVoiceEngine, getVoiceEngine } from "@/lib/voice/engine-registry";
import { unregisterIntegration, getIntegration } from "@/lib/integrations/registry";
import { unregisterAdapter, getAdapterEntry } from "@/lib/integrations/actions/adapter-registry";
import { unregisterWebhookHandler, getWebhookHandler } from "@/lib/integrations/webhooks/registry";
import { unregisterCapabilities, listCapabilities } from "@/lib/agent/capabilities-registry";
import { unregisterPlugin } from "@/lib/plugins/registry";
import { toolBridge } from "@/lib/agent/tool-bridge";
import { unregisterMethodSource } from "@/lib/specs/method/sources";

// The per-item LEDGER (057 design §3.1): everything one item's plugin
// registered through its SDK. BOS — not the plugin — releases these on unload,
// so a deactivate() that forgets one, or throws half-way, cannot leave a route
// answering or a voice engine selectable after the plugin is gone.
//
// The ledgers are also the record of who owns a key: `ownerOfRegistration`
// reads them, so there is no second ownership map to fall out of step. They
// live in the one loaded-plugins map on globalThis — Next compiles
// instrumentation.ts and the route handlers into separate module graphs, and
// both must see the same answer — and an item is in the map from the moment its
// load begins, so two items loading at once (loadAllPlugins) cannot both take
// one key.

export interface Registrations {
  routes: Set<string>;
  settingsPanels: Set<string>;
  voiceEngines: Set<string>;
  integrations: Set<string>;
  adapters: Map<string, [string, string]>;
  webhookHandlers: Map<string, [string, string]>;
  capabilities: Set<string>;
  /** Hook sets, by their plugin id `<itemId>:<setId>` (057 FR-001). */
  hookSets: Set<string>;
  /** `sdk.conversations.onTruncate` and `.onAlternatives` subscriptions to
   *  the store's one observer registry, as the functions that end them
   *  (059 FR-020, 064 FR-007). */
  conversationObservers: Set<() => void>;
  /** Tools registered through `sdk.registerTool`, by name (062 FR-010). */
  tools: Set<string>;
  /** Method sources registered through `sdk.registerMethodSource`, by pack id (074). */
  methodSources: Set<string>;
}

export interface LoadedEntry {
  manifest: BosPluginManifest;
  registrations: Registrations;
  /** The item's real folder its code was loaded from — what its link pointed
   *  at then. Its unload forgets the modules cached under it. */
  root: string;
  /** Undefined while the plugin is still loading (factory or activate()). */
  module?: BosPluginModule;
}

const LOADED_KEY = "__bos_loaded_plugins__" as const;

/** Item id → its entry: every item whose plugin is loaded or loading. */
export function loadedPlugins(): Map<string, LoadedEntry> {
  const g = globalThis as Record<string, unknown>;
  if (!g[LOADED_KEY]) g[LOADED_KEY] = new Map<string, LoadedEntry>();
  return g[LOADED_KEY] as Map<string, LoadedEntry>;
}

export function emptyRegistrations(): Registrations {
  return {
    routes: new Set(),
    settingsPanels: new Set(),
    voiceEngines: new Set(),
    integrations: new Set(),
    adapters: new Map(),
    webhookHandlers: new Map(),
    capabilities: new Set(),
    hookSets: new Set(),
    conversationObservers: new Set(),
    tools: new Set(),
    methodSources: new Set(),
  };
}

/** Release everything in the ledger. Every unregister* is an idempotent delete,
 *  so an entry the plugin already released itself is harmless. Hook sets leave
 *  the plugin registry through unregisterPlugin (an item set has no dispose()). */
export async function releaseRegistrations(itemId: string, r: Registrations): Promise<void> {
  for (const id of r.hookSets) await unregisterPlugin(id);
  r.routes.forEach((id) => unregisterRoutes(id));
  r.settingsPanels.forEach((id) => unregisterSettingsPanel(id));
  r.voiceEngines.forEach((id) => unregisterVoiceEngine(id));
  r.integrations.forEach((id) => unregisterIntegration(id));
  r.adapters.forEach(([integrationId, serviceId]) => unregisterAdapter(integrationId, serviceId));
  r.webhookHandlers.forEach(([integrationId, serviceId]) => unregisterWebhookHandler(integrationId, serviceId));
  if (r.capabilities.size) unregisterCapabilities([...r.capabilities]);
  r.conversationObservers.forEach((end) => end());
  r.conversationObservers.clear();
  // Its tools, their capabilities and groups — and a call still running is
  // stopped, naming the unload (062 FR-010).
  toolBridge().unregisterOwner({ kind: "item", id: itemId });
  r.tools.clear();
  r.methodSources.forEach((id) => unregisterMethodSource(id));
  r.methodSources.clear();
}

/** The kinds of key an item claims for itself (its id-scoped registrations —
 *  routes, settings panels, config — are bound by id instead). */
export type OwnedKind = "voice engine" | "integration" | "adapter" | "webhook handler" | "capability";

/** BOS itself: a key the registry holds that no item's ledger records — a
 *  built-in voice engine, a static capability id, a service's tools. */
export const BOS_OWNER = "BOS";

const pairKey = (a: string, b: string) => `${a}\u0000${b}`;

/** Who holds `key` of `kind`: an item id, BOS_OWNER, or undefined when free. */
export function ownerOfRegistration(kind: OwnedKind, key: string): string | undefined {
  for (const [itemId, entry] of loadedPlugins()) {
    const r = entry.registrations;
    const held =
      kind === "voice engine" ? r.voiceEngines.has(key)
      : kind === "integration" ? r.integrations.has(key)
      : kind === "adapter" ? r.adapters.has(key)
      : kind === "webhook handler" ? r.webhookHandlers.has(key)
      : r.capabilities.has(key);
    if (held) return itemId;
  }
  const [a, b] = key.split("\u0000");
  const inRegistry =
    kind === "voice engine" ? !!getVoiceEngine(key)
    : kind === "integration" ? !!getIntegration(key)
    : kind === "adapter" ? !!getAdapterEntry(a, b)
    : kind === "webhook handler" ? !!getWebhookHandler(a, b)
    : listCapabilities().some((c) => c.id === key);
  return inRegistry ? BOS_OWNER : undefined;
}

export { pairKey };
