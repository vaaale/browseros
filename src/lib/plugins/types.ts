// Plugin pipeline types — framework-free (shared between server, client, tests).
// Defines the contract between BOS and its optional server-side plugins.

import type { ChatMessage } from "@/lib/assistant/messages";
import type { HookContext, HookScope, RunHooks, RunFinishSummary } from "@/lib/assistant/hooks";

// Re-export so plugin implementations can import from this module.
export type { ChatMessage } from "@/lib/assistant/messages";

// ── Hook context (re-export for convenience) ────────────────────────────────

export type RunContext = HookContext;

// ── Plugin hooks ────────────────────────────────────────────────────────────

/** A plugin's hooks ARE the run's hooks — one declaration, `RunHooks`
 *  (hooks.ts), not a restatement of it (067 A-4: the two had drifted, and every
 *  new point would have been one more copy). */
export type BosPluginHooks = RunHooks;

// ── Response types used by hooks (derived, so they cannot drift) ────────────

export type LLMResponse = Parameters<NonNullable<RunHooks["afterRun"]>>[0];
export type { RunFinishSummary };

// ── Plugin manifest (plugin.json) ───────────────────────────────────────────

export type PluginHookType = keyof BosPluginHooks;

export interface PluginManifest {
  /** Unique plugin identifier (e.g. "bos-compaction", "community-telemetry"). */
  id: string;
  /** Human-readable name. */
  name: string;
  /** Semver version string. */
  version: string;
  /** Always "server-plugin" for now. */
  type: "server-plugin";
  /** Hook types this plugin implements. */
  provides: PluginHookType[];
  /** Optional JSON Schema for plugin configuration. */
  configSchema?: Record<string, unknown>;
  /** Entry module path (relative to plugin dir). Default "index.js". */
  entry?: string;
  /** Optional config app (HTML/JS path relative to plugin dir). */
  configApp?: string;
  /** Settings registration metadata. */
  settingsRegistration?: PluginSettingsRegistration;
  /** Human-readable description. */
  description?: string;
  /** Plugin author. */
  author?: string;
  /** Plugin homepage URL. */
  homepage?: string;
}

export interface PluginSettingsRegistration {
  label: string;
  icon?: string;
  order?: number;
  description?: string;
}

// ── Plugin definition (runtime) ─────────────────────────────────────────────

/** Where a registered plugin came from. Absent on a PluginDefinition: built
 *  into BOS. An item's hook set is a plugin too (057 ADR-1), id
 *  `<itemId>:<setId>`. */
export interface PluginSource {
  kind: "item";
  itemId: string;
  setId: string;
}

export interface PluginDefinition {
  manifest: PluginManifest;
  hooks: BosPluginHooks;
  /** Where its hooks apply. Absent: DEFAULT_HOOK_SCOPE — BOS-owned chat runs. */
  scope?: HookScope;
  /** Cue names this set does not replay into the model's view (060 FR-020).
   *  Declarative, so it travels with the registration rather than being asked
   *  for per turn. */
  cueReplay?: { suppress: string[] };
  /** Longer limits it declared for the points that take one — `prepareTurn`
   *  only (067 ADR-4), validated at registration. */
  budgets?: { prepareTurn?: number };
  source?: PluginSource;
  /** Called once at plugin load time. */
  initialize?: (context: PluginContext) => Promise<void>;
  /** Called on deactivation or shutdown. */
  dispose?: () => Promise<void>;
  /** Get the plugin's current configuration. */
  getConfig?: () => Promise<Record<string, unknown>>;
  /** Set the plugin's configuration. */
  setConfig?: (config: Record<string, unknown>) => Promise<void>;
}

// ── Plugin context (APIs provided to plugins) ───────────────────────────────

export interface PluginContext {
  /** The data directory root. */
  dataDir: string;
  /** Read the conversation transcript. */
  readTranscript: (conversationId: string) => Promise<ChatMessage[]>;
  /** Log a message. */
  log: (level: "debug" | "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;
}

// ── Plugin config (data/config/plugins.json) ────────────────────────────────

export interface PluginsConfig {
  /** Ordered list of active plugin IDs. Execution order follows array order. */
  active: string[];
  /** Plugins the user switched off. Default plugins are activated once, on
   *  first sight; an id listed here is never re-activated by that seeding.
   *  Absent in files written before this field existed (= nothing disabled). */
  disabled?: string[];
  /** Per-plugin configuration keyed by plugin ID. */
  config: Record<string, Record<string, unknown>>;
}

// ── Plugin status (for Settings UI) ─────────────────────────────────────────

/** An installed item whose plugin failed to load (057 FR-004): Settings →
 *  Hooks shows it as a Failed row with the cause. */
export interface ItemPluginLoadFailureView {
  itemId: string;
  itemName: string;
  error: string;
  at: number;
  during: "boot" | "update";
}

/** A hook set's most recent failure (src/lib/plugins/status.ts keeps them). */
export interface HookSetLastError {
  /** What failed: "afterToolCall failed", "afterRun timed out after 15000 ms",
   *  "initialize() failed", … */
  what: string;
  /** "<Error.name>: <message>", as the page shows it. */
  cause: string;
  at: number;
}

/** One registered hook set as Settings → Hooks shows it (057 design §3.6). */
export interface PluginStatus {
  id: string;
  manifest: PluginManifest;
  active: boolean;
  config: Record<string, unknown>;
  /** Built into BOS, or one of an installed item's hook sets. */
  source: { kind: "builtin" } | { kind: "item"; itemId: string; itemName: string };
  /** The run hooks it implements; [] = settings and background work only. */
  hookPoints: PluginHookType[];
  /** Where it applies, resolved: a set that declares none gets DEFAULT_HOOK_SCOPE. */
  scope: HookScope;
  /** Item id → display name, for the items `scope.owners` names. */
  ownerNames: Record<string, string>;
  /** Cue names it does not replay into the model's view (060 FR-020). */
  cueReplay?: { suppress: string[] };
  /** The longer limits it declared (067 ADR-4) — so the page can say why a run
   *  may prepare for minutes. */
  budgets?: { prepareTurn?: number };
  /** Its most recent failure since BOS started. */
  lastError?: HookSetLastError;
}
