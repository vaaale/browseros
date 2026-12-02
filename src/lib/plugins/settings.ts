import "server-only";
import type { PluginStatus, PluginsConfig, ItemPluginLoadFailureView } from "./types";
import {
  listPlugins,
  getPlugin,
  readPluginsConfig,
  updatePluginsConfig,
  ensurePluginInitialized,
  disposePluginIfInitialized,
} from "./registry";
import { lastErrorOf, recordLifecycleFailure } from "./status";
import { DEFAULT_HOOK_SCOPE, HOOK_POINTS } from "@/lib/assistant/hooks";
import { logger } from "@/lib/logging";
import { BUILTIN_PLUGIN_IDS } from "@/plugins/builtin-ids";

// Settings integration — the data layer behind Settings → Hooks (HooksTab).

const COMPONENT = "plugins.settings";

/** What Settings → Hooks shows: every registered plugin, and every installed
 *  item whose plugin failed to load. */
export async function getPluginsForSettings(): Promise<{ plugins: PluginStatus[]; loadFailures: ItemPluginLoadFailureView[] }> {
  const config = await readPluginsConfig();
  const names = itemNames();
  const plugins: PluginStatus[] = [];
  for (const p of runOrder(listPlugins(), config.active)) {
    const id = p.manifest.id;
    const scope = p.scope ?? DEFAULT_HOOK_SCOPE;
    const owned = scope.owners === "any" ? [] : scope.owners.flatMap((o) => (o === "bos" ? [] : [o.item]));
    // An item's set shows its own last failure or its item's — a tool that
    // ignored a stop, a callback that threw — whichever is newer (062 A-9): an
    // item has no row of its own here.
    const lastError = newer(lastErrorOf(id), p.source ? lastErrorOf(p.source.itemId) : undefined);
    plugins.push({
      id,
      manifest: p.manifest,
      active: config.active.includes(id),
      config: config.config[id] ?? {},
      source: p.source ? { kind: "item", itemId: p.source.itemId, itemName: await names(p.source.itemId) } : { kind: "builtin" },
      hookPoints: HOOK_POINTS.filter((h) => typeof p.hooks?.[h] === "function"),
      ...(p.cueReplay ? { cueReplay: p.cueReplay } : {}),
      ...(p.budgets ? { budgets: p.budgets } : {}),
      scope,
      ownerNames: Object.fromEntries(await Promise.all(owned.map(async (itemId) => [itemId, await names(itemId)] as const))),
      ...(lastError ? { lastError } : {}),
    });
  }
  return { plugins, loadFailures: await loadFailureViews(names) };
}

function newer<T extends { at: number }>(a: T | undefined, b: T | undefined): T | undefined {
  if (!a || !b) return a ?? b;
  return b.at > a.at ? b : a;
}

/** The page lists sets in the order they run: the active ones in `active`
 *  order, then the inactive ones in registration order — an inactive set has
 *  no run position. */
function runOrder<T extends { manifest: { id: string } }>(registered: T[], active: string[]): T[] {
  const byId = new Map(registered.map((p) => [p.manifest.id, p]));
  const running = active.flatMap((id) => {
    const p = byId.get(id);
    return p ? [p] : [];
  });
  return [...running, ...registered.filter((p) => !active.includes(p.manifest.id))];
}

/** An item's display name, read once per request: the installed item's, or
 *  its id when it is no longer installed. */
function itemNames(): (itemId: string) => Promise<string> {
  const known = new Map<string, Promise<string>>();
  return (itemId) => {
    let name = known.get(itemId);
    if (!name) {
      name = (async () => {
        const { getInstalledItem } = await import("@/system/items/installed");
        const { getItemDisplayName } = await import("@/lib/marketplace/item-manifest");
        const item = await getInstalledItem(itemId);
        return item ? getItemDisplayName(item) : itemId;
      })();
      known.set(itemId, name);
    }
    return name;
  };
}

async function loadFailureViews(names: (itemId: string) => Promise<string>): Promise<ItemPluginLoadFailureView[]> {
  const { listItemPluginLoadFailures } = await import("@/lib/bos-plugins/loader");
  const views: ItemPluginLoadFailureView[] = [];
  for (const f of listItemPluginLoadFailures()) views.push({ ...f, itemName: await names(f.itemId) });
  return views;
}

/**
 * Save plugin config and optionally toggle active state. Beyond persisting
 * plugins.json, this also runs the plugin's own lifecycle hooks so a Settings
 * change actually takes effect live (no server restart required):
 *   - newly active  → initialize() (e.g. the memory plugin seeds/resumes its
 *     scheduler jobs)
 *   - newly inactive → dispose() (e.g. pauses those jobs)
 *   - config changed on an already-active plugin → setConfig(), if the plugin
 *     defines one (the memory plugin re-seeds jobs with the new intervals)
 * Previously this function only wrote JSON — the toggle and per-field Save
 * buttons in Settings → Hooks had no live effect at all until next boot.
 */
type SettingsPatch = { active?: boolean; config?: Record<string, unknown>; order?: number };

/** One Settings change applied to a plugins.json config, in place. Pure, so it
 *  can be applied to a copy (to learn what the change does) and then to the
 *  freshly read file inside the one queued writer. */
function applySettingsPatch(config: PluginsConfig, patch: SettingsPatch, pluginId: string): void {
  if (patch.active !== undefined) {
    const idx = config.active.indexOf(pluginId);
    if (patch.active && idx === -1) {
      config.active.push(pluginId);
    } else if (!patch.active && idx !== -1) {
      config.active.splice(idx, 1);
    }
    // Remember an explicit switch-off, so ensureDefaultPlugins() — which runs
    // on every Settings load — doesn't switch a default plugin straight back on.
    const disabled = new Set(config.disabled ?? []);
    if (patch.active) disabled.delete(pluginId);
    else disabled.add(pluginId);
    config.disabled = [...disabled];
  }

  if (patch.config) {
    config.config[pluginId] = { ...(config.config[pluginId] ?? {}), ...patch.config };
  }

  if (patch.order !== undefined) {
    // A move within `active` only (an inactive set was refused before this):
    // remove and re-insert at the desired position.
    const idx = config.active.indexOf(pluginId);
    if (idx === -1) return;
    config.active.splice(idx, 1);
    config.active.splice(Math.min(patch.order, config.active.length), 0, pluginId);
  }
}

/** A Settings request that cannot be applied as asked — the caller's to fix (400). */
export class PluginSettingsRefusedError extends Error {}

export async function savePluginSettings(pluginId: string, patch: SettingsPatch): Promise<void> {
  const before = await readPluginsConfig();
  const wasActive = before.active.includes(pluginId);
  const after = structuredClone(before);
  applySettingsPatch(after, { ...patch, order: undefined }, pluginId);
  if (patch.order !== undefined && !after.active.includes(pluginId)) {
    throw new PluginSettingsRefusedError(`${pluginId}: an inactive hook has no run position — switch it on first`);
  }
  applySettingsPatch(after, { order: patch.order }, pluginId);
  const nowActive = after.active.includes(pluginId);
  const plugin = getPlugin(pluginId); // undefined: not loaded in this process — nothing live to run

  // Switching ON: start the plugin before recording it as on. A plugin that
  // cannot start is not saved as active — its hooks would otherwise run on
  // every chat — and the cause goes back to Settings.
  if (plugin && nowActive && !wasActive) {
    await lifecycle(pluginId, "initialize()", () => ensurePluginInitialized(pluginId));
  }

  await updatePluginsConfig((config) => {
    // Re-judged on the file as it is now: it may have changed since `before`.
    applySettingsPatch(config, { ...patch, order: undefined }, pluginId);
    if (patch.order !== undefined && !config.active.includes(pluginId)) {
      throw new PluginSettingsRefusedError(`${pluginId}: an inactive hook has no run position — switch it on first`);
    }
    applySettingsPatch(config, { order: patch.order }, pluginId);
  });
  if (!plugin) return;

  // Switching OFF is saved first: whatever dispose() does, the user's choice
  // stands and the hooks stop. A dispose() failure is still reported.
  if (!nowActive && wasActive) {
    await lifecycle(pluginId, "dispose()", () => disposePluginIfInitialized(pluginId));
  } else if (nowActive && wasActive && patch.config && plugin.setConfig) {
    await lifecycle(pluginId, "setConfig()", () => plugin.setConfig!(patch.config!));
  }
}

/** Run one plugin lifecycle step; a failure is logged with its cause,
 *  recorded as the plugin's last error, and rethrown with the plugin and step
 *  named, so the Settings request fails with the cause. */
async function lifecycle(pluginId: string, step: "initialize()" | "dispose()" | "setConfig()", run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    const message = `plugin ${pluginId}: ${step} failed: ${(err as Error).message}`;
    logger().error(COMPONENT, message, err);
    recordLifecycleFailure(pluginId, step, err);
    throw new Error(message, { cause: err });
  }
}

/** Reorder the run pipeline (FR-010, SC-003): the active sets, in the order
 *  given, then any active set the list left out, in its old order. An id that
 *  is not active — switched off, unknown — is ignored: a reorder switches
 *  nothing on and nothing off. */
export async function setPluginOrder(orderedIds: string[]): Promise<void> {
  await updatePluginsConfig((config) => {
    const named = [...new Set(orderedIds)].filter((id) => config.active.includes(id));
    config.active = [...named, ...config.active.filter((id) => !named.includes(id))];
  });
}

/** Switch on an item's new hook sets at install (057 FR-005b): each id that is
 *  neither active nor switched off by the user is appended to `active` — after
 *  BOS's built-ins, which are always placed first. A set the user switched off
 *  stays off across reinstalls; uninstall leaves plugins.json alone, so a
 *  reinstall or an update comes back in the same order and state. */
export async function enableItemHookSets(ids: string[]): Promise<void> {
  if (!ids.length) return;
  await updatePluginsConfig((config) => {
    const disabled = new Set(config.disabled ?? []);
    const added = ids.filter((id) => !config.active.includes(id) && !disabled.has(id));
    if (!added.length) return false;
    config.active.push(...added);
  });
}

/** Activate the default plugins (compaction + memory + self-heal triggers) the
 *  first time they are seen. Runs on every Settings → Hooks load and once per
 *  process from the runs route, so it must never undo the user's choice: a
 *  default the user switched off (`disabled`) stays off.
 *
 *  A default is started before it is recorded as on — the rule a Settings
 *  switch-on follows (savePluginSettings). It used to be written into
 *  plugins.json only: on a fresh install the boot step has nothing to start
 *  yet, so memory was "on" with no scheduler jobs until the next restart, and
 *  a default whose switch-on had just failed was switched straight back on by
 *  the next load. One that cannot start stays off, logged and recorded as its
 *  last error (lifecycle()); the next load tries it again. */
export async function ensureDefaultPlugins(): Promise<void> {
  const before = await readPluginsConfig();
  const disabledBefore = new Set(before.disabled ?? []);
  // Built-ins register when src/plugins/builtins.ts loads; one this process has
  // not registered has nothing to switch on yet.
  const candidates = BUILTIN_PLUGIN_IDS.filter((id) => getPlugin(id) && !before.active.includes(id) && !disabledBefore.has(id));
  const started: string[] = [];
  for (const id of candidates) {
    try {
      await lifecycle(id, "initialize()", () => ensurePluginInitialized(id));
      started.push(id);
    } catch (err) {
      // Logged with its cause and recorded by lifecycle(); the others still start.
      logger().warn(COMPONENT, "default plugin left off: it did not start", { data: { id, error: (err as Error).message } });
    }
  }
  if (!started.length) return;
  const now = await updatePluginsConfig((config) => {
    const disabled = new Set(config.disabled ?? []);
    // Re-judged on the file as it is now: the user may have switched one off
    // while it was starting.
    const added = started.filter((id) => !config.active.includes(id) && !disabled.has(id));
    if (!added.length) return false;
    config.active.unshift(...added);
    for (const id of added) logger().info(COMPONENT, "default-plugin.activated", { data: { id } });
  });
  // Started, then switched off by the user meanwhile: it must not keep running.
  for (const id of started.filter((id) => !now.active.includes(id))) {
    await lifecycle(id, "dispose()", () => disposePluginIfInitialized(id));
  }
}
