import "server-only";
import { makeItemConversations } from "./item-conversations";
import { ItemRegistrationRefusedError } from "./refusal";
import { makeItemLlm } from "./item-llm";
import { makeItemEmbeddings } from "./item-embeddings";
import { makeItemMcp } from "./item-mcp";
import { registerRoute, unregisterRoutes } from "./route-registry";
import { registerMethodSource, type MethodSource } from "@/lib/specs/method/sources";
import { registerSettingsPanel, unregisterSettingsPanel, pluginNamespace } from "./settings-registry";
import { registerVoiceEngine, unregisterVoiceEngine } from "@/lib/voice/engine-registry";
import { registerIntegration, unregisterIntegration } from "@/lib/integrations/registry";
import { registerAdapter, unregisterAdapter } from "@/lib/integrations/actions/adapter-registry";
import { registerWebhookHandler, unregisterWebhookHandler } from "@/lib/integrations/webhooks/registry";
import { registerAdditionalCapabilities, unregisterCapabilities } from "@/lib/agent/capabilities-registry";
import { readNamespace, patchNamespace } from "@/lib/config/store";
import { ownerOfRegistration, pairKey, type OwnedKind, type Registrations } from "./ledger";
import { registerPlugin } from "@/lib/plugins/registry";
import { HOOK_POINTS, normalizeScope, PREPARE_TURN_CEILING_MS } from "@/lib/assistant/hooks";
import { PLUGIN_HOOK_TIMEOUT_MS } from "@/lib/plugins/registry";
import type { BosPluginHooks } from "@/lib/plugins/types";
import type { ItemHookSetDeclaration, PluginUse } from "./types";
import { toolBridge, type ItemToolContext } from "@/lib/agent/tool-bridge";
import { makeItemData } from "./item-data";
import { emitItemEvent } from "./events";
import { makeItemVfs } from "./item-vfs";

// The SDK one item's plugin gets — bound to that item (057 FR-002, design §3.1).
//
// Every call is checked before it reaches a registry:
//   - routes, settings panels and config are keyed by the plugin id, which must
//     be the loading item's own id;
//   - voice engines, integrations, adapters, webhook handlers and capabilities
//     have their own key spaces: a key another owner holds — another item, or
//     BOS itself (a built-in engine, a static capability id) — is refused, and
//     so is unregistering one.
// A refusal throws ItemRegistrationRefusedError naming both ids; thrown from the
// factory or activate() it fails the load, and the loader releases the partial
// ledger. What the plugin does register is recorded in its ledger, which BOS
// releases on unload.
//
// This is an integrity contract, not a sandbox (design ADR-3): a plugin is
// in-process code with Node's full access. The trust decision is the consent at
// install.

export { ItemRegistrationRefusedError };

function refuseForeignId(itemId: string, action: string, pluginId: string): never {
  throw new ItemRegistrationRefusedError(
    `plugin "${itemId}" may not ${action} under "${pluginId}" — an item's plugin acts under its own item id only`,
  );
}

const display = (key: string) => key.split("\u0000").join("/");

const HOOK_SET_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface ItemSdkOptions {
  /** The plugin manifest's version, carried by the item's hook sets. */
  version: string;
  /** True while the plugin's factory and activate() run. Hook sets are
   *  registered then, so the loader's enabling step sees every one of them. */
  isLoading: () => boolean;
  /** What the plugin manifest declares it uses (065 FR-009) — read by the one
   *  reader, src/lib/bos-plugins/manifest.ts. */
  uses: readonly PluginUse[];
  /** Hands the loader a registration that settles after its call returns
   *  (`sdk.registerTool`), so the load can fail on its refusal. */
  track: (outcome: Promise<unknown>) => void;
}

/** An item's hook set, validated, as a plugin in the one registry (057 ADR-1). */
function registerItemHookSet(itemId: string, r: Registrations, opts: ItemSdkOptions, decl: ItemHookSetDeclaration): void {
  const refuse = (why: string): never => {
    throw new ItemRegistrationRefusedError(`plugin "${itemId}" may not register hook set ${JSON.stringify((decl as { id?: unknown })?.id)}: ${why}`);
  };
  if (!opts.isLoading()) refuse("hook sets are registered while the plugin loads (in its factory or activate())");
  if (!decl || typeof decl !== "object") refuse("the declaration is not an object");
  if (typeof decl.id !== "string" || !HOOK_SET_ID_RE.test(decl.id)) refuse(`its id must match ${HOOK_SET_ID_RE}`);
  const pluginId = `${itemId}:${decl.id}`;
  if (r.hookSets.has(pluginId)) refuse("this plugin already registered a set with that id");
  if (!decl.hooks || typeof decl.hooks !== "object") refuse("it has no hooks");
  for (const [point, fn] of Object.entries(decl.hooks)) {
    if (!(HOOK_POINTS as readonly string[]).includes(point)) refuse(`"${point}" is not a hook point (${HOOK_POINTS.join(", ")})`);
    if (typeof fn !== "function") refuse(`its ${point} is not a function`);
  }
  let scope;
  try {
    scope = normalizeScope(decl.scope, itemId);
  } catch (err) {
    refuse((err as Error).message);
  }
  const hooks = decl.hooks as BosPluginHooks;
  // Declarative, so it is validated here rather than trusted at read time: a
  // non-string cue name would silently suppress nothing (060 FR-020).
  if (decl.cueReplay !== undefined) {
    if (!decl.cueReplay || !Array.isArray(decl.cueReplay.suppress)) refuse("its cueReplay must be { suppress: string[] }");
    for (const name of decl.cueReplay.suppress) if (typeof name !== "string") refuse("every suppressed cue name must be a string");
  }
  // Declarative too (067 ADR-4): a budget that would do nothing, or more than
  // BOS lets a run wait, is refused here — the load fails naming it.
  if (decl.budgets !== undefined) {
    if (!decl.budgets || typeof decl.budgets !== "object" || Array.isArray(decl.budgets)) refuse("its budgets must be { prepareTurn: <milliseconds> }");
    for (const [point, ms] of Object.entries(decl.budgets)) {
      if (point !== "prepareTurn") refuse(`only prepareTurn takes a budget — every other hook keeps ${PLUGIN_HOOK_TIMEOUT_MS} ms (it gave one for ${point})`);
      if (!hooks.prepareTurn) refuse("it gives a budget for prepareTurn, which it does not declare");
      if (typeof ms !== "number" || !Number.isInteger(ms) || ms <= 0) refuse(`its prepareTurn budget must be a whole number of milliseconds above 0, not ${JSON.stringify(ms)}`);
      if (ms > PREPARE_TURN_CEILING_MS) refuse(`its prepareTurn budget ${ms} ms is above BOS's ceiling of ${PREPARE_TURN_CEILING_MS} ms (10 min)`);
    }
  }
  registerPlugin({
    manifest: {
      id: pluginId,
      name: typeof decl.name === "string" && decl.name.trim() ? decl.name : decl.id,
      version: opts.version,
      type: "server-plugin",
      provides: Object.keys(hooks) as (keyof BosPluginHooks)[],
      ...(typeof decl.description === "string" ? { description: decl.description } : {}),
    },
    hooks,
    scope,
    ...(decl.cueReplay ? { cueReplay: { suppress: [...decl.cueReplay.suppress] } } : {}),
    ...(decl.budgets?.prepareTurn !== undefined ? { budgets: { prepareTurn: decl.budgets.prepareTurn } } : {}),
    source: { kind: "item", itemId, setId: decl.id },
  });
  r.hookSets.add(pluginId);
}

/** What an item declares for one tool (062 ADR-6). */
export interface ItemToolDeclaration {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** The tool's group, declared in full by the item. */
  group: { id: string; name: string; description: string; aliases?: string[] };
  parallelSafe?: boolean;
}

/** An item tool's handler: a string, or anything JSON can carry. */
export type ItemToolHandler = (input: unknown, ctx: Readonly<ItemToolContext>) => Promise<unknown>;

/** `sdk.registerTool` (062 ADR-6): one of the item's tools, registered in the
 *  ONE tool bridge — answered in process by `handler`, offered only to the
 *  item's own agents in its own conversations (the run gate). While the plugin
 *  loads only, as hook sets: its tools are known when its load succeeds and
 *  gone when it unloads. The outcome is handed to the loader (`track`), which
 *  fails the load on a refusal even if the plugin never awaits it; the promise
 *  the plugin gets rejects with the same ToolRegistrationRefusedError. */
function registerItemTool(itemId: string, r: Registrations, opts: ItemSdkOptions, decl: ItemToolDeclaration, handler: ItemToolHandler): Promise<void> {
  const name = (decl as { name?: unknown } | undefined)?.name;
  const refused = (why: string) =>
    Promise.reject(new ItemRegistrationRefusedError(`plugin "${itemId}" may not register tool ${JSON.stringify(name)}: ${why}`));
  if (!opts.isLoading()) return refused("tools are registered while the plugin loads (in its factory or activate())");
  if (!decl || typeof decl !== "object") return refused("the declaration is not an object");
  if (typeof handler !== "function") return refused("its handler is not a function");
  if (!decl.group || typeof decl.group !== "object") return refused("it needs a group: { id, name, description, aliases? }");
  const registered = toolBridge()
    .register(
      { kind: "item", id: itemId },
      {
        name: decl.name,
        description: decl.description,
        inputSchema: decl.inputSchema,
        group: decl.group.id,
        ...(decl.parallelSafe === true ? { parallelSafe: true } : {}),
      },
      [decl.group],
      handler,
    )
    .then(() => {
      r.tools.add(decl.name);
    });
  opts.track(registered);
  return registered;
}

export function makeItemSdk(itemId: string, r: Registrations, opts: ItemSdkOptions) {
  const ownId = (action: string, pluginId: string) => {
    if (pluginId !== itemId) refuseForeignId(itemId, action, pluginId);
  };
  /** Refuse a key another owner holds; a key held by no one, or by this item, passes. */
  const claim = (kind: OwnedKind, key: string, verb: "register" | "unregister") => {
    const owner = ownerOfRegistration(kind, key);
    if (owner !== undefined && owner !== itemId) {
      throw new ItemRegistrationRefusedError(`plugin "${itemId}" may not ${verb} ${kind} "${display(key)}": it belongs to "${owner}"`);
    }
  };

  return {
    itemId,
    /** The item's own data directory (057 FR-013, FR-014). */
    data: makeItemData(itemId),
    /** The user's files, as the VFS (057 FR-015) — never the conversation
     *  store's directory, nor a branch-scoped mount. */
    vfs: makeItemVfs(itemId),
    /** Events for the item's own app (057 FR-020). */
    events: { emit: (event: object) => emitItemEvent(itemId, event) },
    /** The item's OWN conversations (059 FR-025b) — a binding over the one
     *  conversation store, never a second way in. Bound to this item's id, so
     *  it cannot name another owner. */
    conversations: makeItemConversations(itemId, { registrations: r, isLoading: opts.isLoading }),
    llm: makeItemLlm(itemId),
    /** Embeddings with BOS's configured model (065) — only for a plugin that
     *  declares `"uses": ["embeddings"]`. */
    embeddings: makeItemEmbeddings(itemId, opts.uses),
    /** MCP tools, called as one of the item's own agents (062) — only for a
     *  plugin that declares `"uses": ["mcp"]`. */
    mcp: makeItemMcp(itemId, opts.uses),
    /** Give the item's own agents a tool (062 FR-006) — only while the plugin
     *  loads. */
    registerTool: (decl: ItemToolDeclaration, handler: ItemToolHandler): Promise<void> => registerItemTool(itemId, r, opts, decl, handler),
    /** Register a hook set (057 FR-001) — only while the plugin loads. */
    registerHooks: (set: ItemHookSetDeclaration) => registerItemHookSet(itemId, r, opts, set),
    registerRoute: (...args: Parameters<typeof registerRoute>) => {
      ownId("register a route", args[0]);
      r.routes.add(args[0]);
      registerRoute(...args);
    },
    unregisterRoutes: (pluginId: string) => {
      ownId("unregister routes", pluginId);
      unregisterRoutes(pluginId);
      r.routes.delete(pluginId);
    },
    /** The item's method pack's upstream source (074 FR-002): bound to the
     *  item's id, which is its pack's id. Released on unload. */
    registerMethodSource: (source: MethodSource) => {
      registerMethodSource(itemId, source);
      r.methodSources.add(itemId);
    },
    registerSettingsPanel: (entry: Parameters<typeof registerSettingsPanel>[0]) => {
      ownId("register a settings panel", entry.pluginId);
      r.settingsPanels.add(entry.pluginId);
      registerSettingsPanel(entry);
    },
    unregisterSettingsPanel: (pluginId: string) => {
      ownId("unregister a settings panel", pluginId);
      unregisterSettingsPanel(pluginId);
      r.settingsPanels.delete(pluginId);
    },
    registerVoiceEngine: (engine: Parameters<typeof registerVoiceEngine>[0]) => {
      claim("voice engine", engine.id, "register");
      // Registered first: an engine the registry refuses (066 ADR-2) is not
      // the item's to release.
      registerVoiceEngine(engine);
      r.voiceEngines.add(engine.id);
    },
    unregisterVoiceEngine: (id: string) => {
      claim("voice engine", id, "unregister");
      unregisterVoiceEngine(id);
      r.voiceEngines.delete(id);
    },
    registerIntegration: (manifest: Parameters<typeof registerIntegration>[0]) => {
      claim("integration", manifest.id, "register");
      r.integrations.add(manifest.id);
      registerIntegration(manifest);
    },
    unregisterIntegration: (id: string) => {
      claim("integration", id, "unregister");
      unregisterIntegration(id);
      r.integrations.delete(id);
    },
    registerAdapter: (...args: Parameters<typeof registerAdapter>) => {
      const key = pairKey(args[0], args[1]);
      claim("adapter", key, "register");
      r.adapters.set(key, [args[0], args[1]]);
      registerAdapter(...args);
    },
    unregisterAdapter: (integrationId: string, serviceId: string) => {
      const key = pairKey(integrationId, serviceId);
      claim("adapter", key, "unregister");
      unregisterAdapter(integrationId, serviceId);
      r.adapters.delete(key);
    },
    registerWebhookHandler: (...args: Parameters<typeof registerWebhookHandler>) => {
      const key = pairKey(args[0], args[1]);
      claim("webhook handler", key, "register");
      r.webhookHandlers.set(key, [args[0], args[1]]);
      registerWebhookHandler(...args);
    },
    unregisterWebhookHandler: (integrationId: string, serviceId: string) => {
      const key = pairKey(integrationId, serviceId);
      claim("webhook handler", key, "unregister");
      unregisterWebhookHandler(integrationId, serviceId);
      r.webhookHandlers.delete(key);
    },
    registerAdditionalCapabilities: (caps: Parameters<typeof registerAdditionalCapabilities>[0]) => {
      for (const c of caps) claim("capability", c.id, "register");
      for (const c of caps) r.capabilities.add(c.id);
      registerAdditionalCapabilities(caps);
    },
    unregisterCapabilities: (ids: string[]) => {
      for (const id of ids) claim("capability", id, "unregister");
      unregisterCapabilities(ids);
      for (const id of ids) r.capabilities.delete(id);
    },
    /** This plugin's own config (namespace plugin:<itemId>). */
    readConfig: async (pluginId: string) => {
      ownId("read config", pluginId);
      return readNamespace(pluginNamespace(pluginId));
    },
    /** Patch this plugin's own config. */
    patchConfig: async (pluginId: string, patch: Record<string, unknown>) => {
      ownId("patch config", pluginId);
      return patchNamespace(pluginNamespace(pluginId), patch);
    },
  };
}

/** What an item's plugin factory receives (`module.exports = (sdk) => …`). */
export type ItemSdk = ReturnType<typeof makeItemSdk>;
