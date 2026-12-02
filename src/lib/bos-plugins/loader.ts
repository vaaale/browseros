import "server-only";
import path from "path";
import { promises as fs } from "fs";
import { createRequire } from "module";
import type { BosPluginManifest, BosPluginModule, BosPluginContext } from "./types";
import { makeItemSdk, type ItemSdk } from "./sdk";
import { loadedPlugins, emptyRegistrations, releaseRegistrations } from "./ledger";
import { readPluginManifestAt } from "./manifest";
import { enableItemHookSets } from "@/lib/plugins/settings";
import { logger } from "@/lib/logging";
import { clearLastError } from "@/lib/plugins/status";

// Loads, unloads and reloads INSTALLED ITEMS' plugins — keyed by item id
// (057 FR-003). An item's plugin is its `plugin/` facet, read through the item
// link `system/<id>`; its `bos-plugin.json` must name that same id. The SDK it
// gets is bound to the item (./sdk.ts) and everything it registers is recorded
// in its ledger (./ledger.ts), which BOS releases on unload.

/** Why an installed item's plugin is not running (057 FR-004): kept per
 *  process, on globalThis so the Settings route's module graph reads what
 *  instrumentation's boot recorded. Written where a load the item survives
 *  fails — at boot, and (from the reload) on update; a FRESH install that fails
 *  is not installed at all, and its caller shows the cause. Cleared by a
 *  successful load and by uninstall. */
export interface ItemPluginLoadFailure {
  error: string;
  at: number;
  during: "boot" | "update";
}

const FAILURES_KEY = "__bosItemPluginLoadFailures" as const;

function loadFailures(): Map<string, ItemPluginLoadFailure> {
  const g = globalThis as Record<string, unknown>;
  if (!g[FAILURES_KEY]) g[FAILURES_KEY] = new Map<string, ItemPluginLoadFailure>();
  return g[FAILURES_KEY] as Map<string, ItemPluginLoadFailure>;
}

/** Every item whose plugin failed to load, with the cause. */
export function listItemPluginLoadFailures(): ({ itemId: string } & ItemPluginLoadFailure)[] {
  return [...loadFailures()].map(([itemId, f]) => ({ itemId, ...f }));
}

/** Forget an item's load failure (its uninstall). */
export function clearItemPluginLoadFailure(itemId: string): void {
  loadFailures().delete(itemId);
}

function makeContext(pluginId: string): BosPluginContext {
  const log = (level: "info" | "warn" | "error") => (msg: string) =>
    logger().log({ level, component: `bos-plugin.${pluginId}`, msg });
  return { pluginId, log: { info: log("info"), warn: log("warn"), error: log("error") } };
}

/** The item's folder as it is NOW: the real path its link `system/<id>`
 *  points at, resolved by the filesystem (not by Node's module loader, which
 *  remembers what a path resolved to for the life of the process). */
async function itemRootOf(itemId: string): Promise<string> {
  const { itemLinkPath } = await import("@/system/items/installed");
  return fs.realpath(itemLinkPath(itemId));
}

/** Load and activate one installed item's plugin. Throws when it cannot be
 *  read, imported or activated — after releasing anything it registered before
 *  failing — so an install never reports success for a plugin that is not
 *  running. An item whose plugin is already loaded (or loading) is a no-op. */
export async function loadItemPlugin(itemId: string): Promise<void> {
  const loaded = loadedPlugins();
  if (loaded.has(itemId)) return;
  // Third-party code runs only with the user's consent for the item (057
  // FR-005a) — checked here, so boot, install and reload are all gated by the
  // one policy.
  const { getInstalledItem } = await import("@/system/items/installed");
  const item = await getInstalledItem(itemId);
  if (!item) throw new Error(`item "${itemId}" is not installed`);
  const { assertMayRunItemCode } = await import("@/system/items/origin-opt-in");
  await assertMayRunItemCode(item);
  // Loaded from where the link points NOW, never through the link: Node
  // remembers what a path resolved to for the life of the process (its path
  // cache, and a private realpath cache no API clears), so requiring
  // `system/<id>/plugin/…` after the item was reinstalled from another folder
  // resolves to the OLD folder and runs the old code.
  const root = await itemRootOf(itemId);
  const pluginDir = path.join(root, "plugin");
  // The one reader of the manifest (065 D-5): its id must name the item, and
  // its `uses` must be known declarations.
  const { manifest, uses } = await readPluginManifestAt(pluginDir, itemId);
  if (loaded.has(itemId)) return;

  const registrations = emptyRegistrations();
  // In the map from the start of the load, so the item's ledger is seen by
  // ownerOfRegistration while its factory and activate() run.
  loaded.set(itemId, { manifest, registrations, root });
  const entryFile = path.join(pluginDir, manifest.entry ?? "index.js");
  let loading = true;
  // Registrations that settle after the call returns (sdk.registerTool) report
  // here; the load waits for them and fails on the first refusal.
  // Bound to an outcome at once — the plugin may never await it — so a
  // refusal is the load's failure, never an unhandled rejection.
  const pending: Promise<unknown>[] = [];
  const track = (p: Promise<unknown>) => {
    pending.push(p.then(() => undefined, (err: unknown) => err));
  };
  const sdk = makeItemSdk(itemId, registrations, { version: manifest.version, isLoading: () => loading, uses, track });
  try {
    let mod: BosPluginModule;
    try {
      // Node's own require, not an ESM import(): its cache is the one an
      // unload can purge (an import() keeps its URL cached for the life of the
      // process), so an updated item's new code is what loads.
      const raw = createRequire(entryFile)(entryFile) as unknown;
      // Support two export patterns:
      //   1. Factory function: module.exports = (sdk) => { ... return { activate, deactivate } }
      //   2. Object: module.exports = { activate, deactivate }
      const exported = (raw as { default?: unknown }).default ?? raw;
      mod = typeof exported === "function"
        ? (exported as (sdk: ItemSdk) => BosPluginModule)(sdk)
        : (exported as BosPluginModule);
    } catch (err) {
      throw new Error(`plugin ${itemId} could not be loaded from ${entryFile}: ${(err as Error).message}`, { cause: err });
    }
    try {
      await mod.activate?.(makeContext(itemId));
    } catch (err) {
      throw new Error(`plugin ${itemId}: activate() failed: ${(err as Error).message}`, { cause: err });
    }
    // Registrations that settle after their call (sdk.registerTool): the load
    // waits for them, and the first refusal fails it.
    const refusal = (await Promise.all(pending)).find((outcome) => outcome !== undefined);
    if (refusal !== undefined) {
      throw new Error(`plugin ${itemId}: a registration was refused: ${(refusal as Error).message}`, { cause: refusal });
    }
    loading = false;
    // Its new hook sets are switched on, after BOS's built-ins (FR-005b). A
    // plugins.json that cannot be written fails the load with the cause.
    await enableItemHookSets([...registrations.hookSets]);
    loaded.set(itemId, { manifest, registrations, root, module: mod });
    loadFailures().delete(itemId);
    // The item's last failure (a tool that ignored a stop, a callback that
    // threw) was its old code's: the new code starts with none (A-9).
    clearLastError(itemId);
  } catch (err) {
    loading = false;
    // A registration still settling would land after the release below.
    await Promise.all(pending);
    await releaseRegistrations(itemId, registrations);
    loaded.delete(itemId);
    forgetItemModules(root);
    throw err;
  }
  logger().info(`bos-plugin.${itemId}`, `loaded v${manifest.version}`);
}

export interface LoadAllResult {
  /** Items whose plugin could not be loaded, with the cause. */
  failed: { id: string; error: string }[];
}

/**
 * Load every installed item's plugin facet. A plugin is an ordinary item (035
 * FR-008) — discovered by the ONE shared installed-item scan, not by listing a
 * private plugin directory. `dataDir()/bos-plugins/` is gone.
 *
 * One plugin failing does not stop the others (this runs at boot): each
 * failure is logged with its cause and returned.
 */
export async function loadAllPlugins(): Promise<LoadAllResult> {
  const { listInstalledItems } = await import("@/system/items/installed");
  const items = (await listInstalledItems()).filter((i) => i.facets.plugin && !i.broken);
  const outcomes = await Promise.allSettled(items.map((i) => loadItemPlugin(i.id)));
  const failed: LoadAllResult["failed"] = [];
  outcomes.forEach((o, n) => {
    if (o.status === "fulfilled") return;
    const error = (o.reason as Error).message;
    failed.push({ id: items[n].id, error });
    loadFailures().set(items[n].id, { error, at: Date.now(), during: "boot" });
    logger().error("bos-plugins", `plugin ${items[n].id} failed to load`, o.reason, { error });
  });
  return { failed };
}

/** The manifests of the items whose plugin is loaded (not still loading). */
export function listLoadedPlugins(): BosPluginManifest[] {
  return [...loadedPlugins().values()].filter((e) => e.module).map((e) => e.manifest);
}

export function getLoadedPluginModule(itemId: string): BosPluginModule | undefined {
  return loadedPlugins().get(itemId)?.module;
}

/** Deactivate and unload an item's plugin. Everything it registered is
 *  released and it is forgotten even when its deactivate() throws; that error
 *  is then rethrown so the caller can report it. Not loaded: a no-op. */
export async function unloadItemPlugin(itemId: string): Promise<void> {
  const entry = loadedPlugins().get(itemId);
  if (!entry?.module) return;
  try {
    await entry.module.deactivate?.(makeContext(itemId));
  } finally {
    await releaseRegistrations(itemId, entry.registrations);
    loadedPlugins().delete(itemId);
    forgetItemModules(entry.root);
  }
}

/** When an item's code stops running (an unload, a failed load), every
 *  module Node cached from the folder it was LOADED from — its plugin AND any
 *  of the item's own modules it required, outside `plugin/` too — is dropped,
 *  so the next load reads the files on disk: after an update in place, or a
 *  reinstall from the same folder or another. Keyed by the recorded root, not
 *  by the link: the link may point elsewhere by now (a reinstall from another
 *  marketplace), and Node keys its cache by realpath. */
function forgetItemModules(root: string): void {
  const prefix = root + path.sep;
  const cache = createRequire(prefix).cache;
  for (const key of Object.keys(cache)) if (key.startsWith(prefix)) delete cache[key];
}

/** An installed item updated in place (a sync, a rebuild): its old code is
 *  released first, then its new code loads through the item's link; its hook
 *  sets register again, and plugins.json already holds their order and enabled
 *  state. A reload that fails leaves the plugin UNLOADED — never the old code
 *  half running — with the failure recorded as an `update` one, and rejects. */
export async function reloadItemPlugin(itemId: string): Promise<void> {
  try {
    await unloadItemPlugin(itemId);
  } catch (err) {
    // The old code's deactivate() failed. unloadItemPlugin released its ledger
    // regardless, so nothing of it is left registered: the update goes on — a
    // deliberate containment, an item's new code must not be held back by its
    // old code's shutdown — and the failure is logged with its cause.
    logger().error("bos-plugins", `plugin ${itemId}: the old code's deactivate() failed during an update`, err);
  }
  try {
    await loadItemPlugin(itemId);
  } catch (err) {
    loadFailures().set(itemId, { error: (err as Error).message, at: Date.now(), during: "update" });
    throw err;
  }
}
