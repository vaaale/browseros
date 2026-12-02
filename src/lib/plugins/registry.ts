import "server-only";
import type { PluginDefinition, PluginContext, PluginsConfig } from "./types";
import type { HookSet } from "@/lib/assistant/hooks";
import { enqueuePerKey } from "@/lib/agent/write-queue";
import { dataDir } from "@/os/data-dir";
import { clearLastError, recordLifecycleFailure } from "./status";

// ── Global registry ─────────────────────────────────────────────────────────
// Uses globalThis for hot-reload safety, matching the existing __bosRunHooks
// pattern in src/lib/assistant/hooks.ts.

const g = globalThis as unknown as { __bosPluginRegistry?: PluginRegistryState };

interface PluginRegistryState {
  plugins: Map<string, PluginDefinition>;
  contexts: Map<string, PluginContext>;
}

function state(): PluginRegistryState {
  if (!g.__bosPluginRegistry) {
    g.__bosPluginRegistry = { plugins: new Map(), contexts: new Map() };
  }
  return g.__bosPluginRegistry;
}

/** Register a plugin. Replaces any existing plugin with the same id. */
export function registerPlugin(def: PluginDefinition): void {
  state().plugins.set(def.manifest.id, def);
}

/** Unregister a plugin by id, disposing it first if it was started. The plugin
 *  is removed even when dispose() throws — it must stop running either way —
 *  and the dispose() error is then rethrown to the caller. */
export async function unregisterPlugin(id: string): Promise<void> {
  try {
    await disposePluginIfInitialized(id);
  } finally {
    state().plugins.delete(id);
    state().contexts.delete(id);
    clearLastError(id);
  }
}

/** Get a registered plugin by id. */
export function getPlugin(id: string): PluginDefinition | undefined {
  return state().plugins.get(id);
}

/** List all registered plugins in registration order — active or not. This is
 *  the Settings view (every plugin the user can toggle); a run must use
 *  `activePlugins()` instead. */
export function listPlugins(): PluginDefinition[] {
  return [...state().plugins.values()];
}

/** The plugins whose hooks a run composes: those switched on in Settings →
 *  Plugins, in the order configured there (`plugins.json` `active`). An id in
 *  `active` that is not registered in this process is skipped — it has no
 *  hooks to run. */
export async function activePlugins(): Promise<PluginDefinition[]> {
  const { active } = await readPluginsConfig();
  const registered = state().plugins;
  return active.flatMap((id) => {
    const def = registered.get(id);
    return def ? [def] : [];
  });
}

/** Get the context for a plugin. */
export function getPluginContext(id: string): PluginContext | undefined {
  return state().contexts.get(id);
}

/** Store a plugin context (called during initialization). */
export function setPluginContext(id: string, ctx: PluginContext): void {
  state().contexts.set(id, ctx);
}

// ── Hook composition ────────────────────────────────────────────────────────
// Plugins do not have a composer of their own: each active plugin is one named
// set in the run's ONE composer (composeHooks, src/lib/assistant/hooks.ts),
// guarded by the one guard under the plugin limit below (055 D-1).

/** Each plugin's hook invocations run under this limit. */
export const PLUGIN_HOOK_TIMEOUT_MS = 15_000;

/** The run's view of the active plugins: one named set per plugin with hooks,
 *  in the order given (activePlugins(): the order configured in Settings). */
export function pluginHookSets(plugins: PluginDefinition[]): HookSet[] {
  return plugins
    .filter((p) => p.hooks)
    .map((p) => ({
      id: p.manifest.id,
      hooks: p.hooks,
      limitMs: PLUGIN_HOOK_TIMEOUT_MS,
      ...(p.scope ? { scope: p.scope } : {}),
      ...(p.cueReplay ? { cueReplay: p.cueReplay } : {}),
      ...(p.budgets ? { budgets: p.budgets } : {}),
    }));
}

// ── Config persistence ──────────────────────────────────────────────────────
//
// plugins.json (`data/config/plugins.json`, the config store's "plugins"
// namespace) has ONE writer: every read-modify-write runs through
// updatePluginsConfig, queued per data root on the process-wide write queue —
// so Settings, ensureDefaultPlugins, the compaction tab, the memory plugin, the
// legacy migration and the item plugin loader can never interleave and lose a
// change, whichever module instance they run in (057 design §3.2, S2). Reads are
// not queued: every write is atomic, so a read sees a whole file.

const pluginsConfigKey = () => `plugins-config:${dataDir()}`;

export async function readPluginsConfig(): Promise<PluginsConfig> {
  const { readNamespace } = await import("@/lib/config/store");
  const raw = await readNamespace("plugins");
  return {
    active: Array.isArray(raw.active) ? (raw.active as string[]) : [],
    disabled: Array.isArray(raw.disabled) ? (raw.disabled as string[]) : [],
    config: raw.config && typeof raw.config === "object" ? (raw.config as Record<string, Record<string, unknown>>) : {},
  };
}

async function writeNamespaceNow(config: PluginsConfig): Promise<void> {
  const { writeNamespace } = await import("@/lib/config/store");
  await writeNamespace("plugins", config as unknown as Record<string, unknown>);
}

/** Replace the whole file — on the same queue as every read-modify-write, so it
 *  cannot land in the middle of one. */
export async function writePluginsConfig(config: PluginsConfig): Promise<void> {
  await enqueuePerKey(pluginsConfigKey(), () => writeNamespaceNow(config));
}

/** THE read-modify-write of plugins.json. `mutate` changes the freshly read
 *  config in place; returning `false` means it changed nothing, and nothing is
 *  written. Resolves to the config as it now stands. `mutate` must not call
 *  another plugins.json writer (the queue is not re-entrant). */
export async function updatePluginsConfig(
  mutate: (config: PluginsConfig) => void | false | Promise<void | false>,
): Promise<PluginsConfig> {
  return enqueuePerKey(pluginsConfigKey(), async () => {
    const config = await readPluginsConfig();
    if ((await mutate(config)) !== false) await writeNamespaceNow(config);
    return config;
  });
}

export async function patchPluginConfig(pluginId: string, patch: Record<string, unknown>): Promise<void> {
  await updatePluginsConfig((config) => {
    config.config[pluginId] = { ...(config.config[pluginId] ?? {}), ...patch };
  });
}

// ── Lifecycle helpers ────────────────────────────────────────────────────────
//
// Shared by every caller that needs to actually run a plugin's initialize/
// dispose hooks (not just flip its entry in plugins.json). Built-in plugins
// (memory, compaction, self-heal) self-register via a side-effect import in
// their init.ts at module load, so they are always in the in-memory registry
// by the time any of these run.

async function buildPluginContext(id: string): Promise<PluginContext> {
  const { dataDir } = await import("@/os/data-dir");
  const { logger } = await import("@/lib/logging");
  return {
    dataDir: dataDir(),
    readTranscript: async (convId: string) => {
      const { loadConversationMessages } = await import("@/lib/assistant/conversation-store");
      return loadConversationMessages(convId);
    },
    log: (level: "debug" | "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => {
      logger().log({ level, component: `plugins.${id}`, msg, ...(data ? { data } : {}) });
    },
  };
}

/** Call a registered plugin's initialize() if it hasn't run yet this process
 *  (tracked via the presence of its context). Idempotent — safe to call every
 *  time a plugin becomes active, whether that's the first time or the Nth. */
export async function ensurePluginInitialized(id: string): Promise<void> {
  const def = state().plugins.get(id);
  if (!def?.initialize || getPluginContext(id)) return;
  const ctx = await buildPluginContext(id);
  // The context is in place while initialize() runs (a plugin may look itself
  // up), but it only counts as "started" once initialize() succeeded — a failed
  // start must be retried on the next activation, never skipped.
  setPluginContext(id, ctx);
  try {
    await def.initialize(ctx);
  } catch (err) {
    state().contexts.delete(id);
    throw err;
  }
}

/** Forget which plugins were started, without stopping them — for the test
 *  harness only (tests/services/_test-env.ts, at a test's cleanup). "Started"
 *  is kept per process, which is right where the data dir never changes; across
 *  two tests' data dirs it made the second test's switch-on skip initialize(). */
export function _resetStartedPluginsForTests(): void {
  state().contexts.clear();
}

/** Call a registered plugin's dispose() if it was initialized, then drop its
 *  context marker (so a later re-activation calls initialize() again).
 *  Deliberately does NOT remove the plugin from the in-memory registry —
 *  built-in plugins are only ever (re-)registered by their init.ts module
 *  running once at process start, so fully unregistering them here would
 *  make them unrecoverable without a server restart. */
export async function disposePluginIfInitialized(id: string): Promise<void> {
  const def = state().plugins.get(id);
  if (!def?.dispose || !getPluginContext(id)) return;
  try {
    await def.dispose();
  } finally {
    // Even a failed dispose() leaves the plugin no longer "started": the next
    // activation must run initialize() again rather than trust a half-stopped
    // plugin. The error itself propagates to the caller.
    state().contexts.delete(id);
  }
}

/** At boot: start every plugin switched on in Settings → Hooks. One that
 *  cannot start is logged with its cause and recorded as its last error, and
 *  the others still start — one plugin's broken dependency must not keep the
 *  rest from running. */
export async function initializeActivePlugins(): Promise<void> {
  const { logger } = await import("@/lib/logging");
  for (const plugin of await activePlugins()) {
    const id = plugin.manifest.id;
    try {
      await ensurePluginInitialized(id);
    } catch (err) {
      logger().error("plugins", `plugin ${id}: initialize() failed at boot`, err);
      recordLifecycleFailure(id, "initialize()", err);
    }
  }
}
