import "server-only";
import { logger } from "@/lib/logging";

// THE uninstall (057 FR-005c, design §3.5, ADR-6) — behind every uninstall
// button and tool: the Marketplace (POST /api/marketplace uninstall-item),
// Settings → Apps' app rows and Purge, and the agent's app_uninstall tool
// (DELETE /api/apps). There used to be three paths, and only one unloaded a
// plugin: an item uninstalled from its app row kept its plugin, its routes and
// its hook sets running until the next restart, and DELETE /api/services also
// left its consent on record.
//
// Facets come from the INSTALLED item (the one scan), not from a marketplace
// manifest: uninstalling must keep working after the marketplace it came from
// has been removed, and after the manifest stopped declaring a facet that is
// still installed here. Each step needs what the next one removes.

const COMPONENT = "items.uninstall";

export interface UninstallResult {
  /** Problems that did not stop the uninstall but the user must hear about. */
  warnings: string[];
  /** Agents the item brought that the user edited, kept (057 FR-018). */
  keptAgents: { id: string; name: string }[];
}

export async function uninstallItem(itemId: string, opts: { deleteData?: boolean } = {}): Promise<UninstallResult> {
  const { getInstalledItem } = await import("./installed");
  const item = await getInstalledItem(itemId);
  if (!item) throw new Error(`"${itemId}" is not installed.`);
  const warnings: string[] = [];

  // 1. The method pack: descriptor, agent root, template mount — first, so
  //    nothing resolves the pack while its files go away. Stores still bound to
  //    it then render "method not installed"; they must never silently fall back
  //    to spec-kit and reinterpret content authored under another framework.
  if (item.facets.method) {
    const { uninstallMethodPack, registeredPackIdForItem } = await import("@/lib/specs/method/install");
    // Ask the registry which pack this item registered — never guess from the
    // item id when its manifest cannot be read (the guess unregisters nothing
    // and leaves the real pack behind). None registered: nothing to undo.
    const packId = registeredPackIdForItem(item.itemPath);
    if (packId) await uninstallMethodPack(packId);
  }

  // 2. The plugin: its ledger (routes, panels, engines, integrations,
  //    capabilities, hook sets) is released and it is forgotten even when its
  //    deactivate() throws — that is a warning, the plugin is gone either way.
  //    Unconditional: a plugin loaded from an item whose plugin/ has since gone
  //    must still stop.
  const { unloadItemPlugin, clearItemPluginLoadFailure } = await import("@/lib/bos-plugins/loader");
  clearItemPluginLoadFailure(itemId);
  try {
    await unloadItemPlugin(itemId);
  } catch (err) {
    const warning = `plugin ${itemId}: deactivate() failed: ${(err as Error).message}`;
    logger().error(COMPONENT, warning, err);
    warnings.push(warning);
  }
  // Its events go with it (FR-020): the ring is dropped and every open stream
  // of them ends, so its app hears 404 on reconnect rather than silence.
  const { dropItemEvents } = await import("@/lib/bos-plugins/events");
  dropItemEvents(itemId);

  // 3. The service: stopped and unregistered — its link goes in step 6, like
  //    every facet's. A failure to stop it does not stop the uninstall — the
  //    item must still go — but it is returned as a warning (055 D-5).
  if (item.facets.service) {
    const { removeServiceFacet } = await import("@/system/marketplace/install/serviceInstaller");
    try {
      await removeServiceFacet(itemId);
    } catch (err) {
      const warning = `${itemId}: stopping its service failed: ${(err as Error).message}`;
      logger().error(COMPONENT, warning, err);
      warnings.push(warning);
    }
  }

  // 4. The app facet has nothing of its own to remove: under 035 an app is
  //    served through the item link, which goes in step 6.

  // 5. The consent (FR-005a) and the app's grants (035): both were given to
  //    the code installed, so a reinstall — which may bring different code —
  //    asks again and decides them again. Before the link, so a crash in
  //    between leaves an installed item whose code the next boot refuses and
  //    whose app holds no grant: the safe side.
  const { revokeOriginOptIn } = await import("./origin-opt-in");
  await revokeOriginOptIn(itemId);
  const { removeCapabilities } = await import("./capabilities");
  await removeCapabilities(itemId);

  // 6. The link — the definition of "installed" (035 FR-003).
  const { uninstallItemLink } = await import("@/system/marketplace/install/symlinkManager");
  const { keptAgents } = await uninstallItemLink(itemId);

  // 7. Only when the user asked ("Also delete this item's data", off by
  //    default, FR-013): its data directory in canonical data, and the legacy
  //    app-storage mirror. A failure is a warning naming the path — the
  //    uninstall itself is complete.
  if (opts.deleteData) warnings.push(...(await deleteItemData(itemId)));

  logger().info(COMPONENT, "item uninstalled", { itemId, facets: Object.keys(item.facets).filter((f) => item.facets[f as keyof typeof item.facets]), warnings: warnings.length });
  return { warnings, keptAgents };
}

/** An item's data: everything it stored — its data directory and its app
 *  storage. Its paths come from the modules that own them. */
async function itemDataPaths(itemId: string): Promise<string[]> {
  const { itemDataDir } = await import("@/lib/bos-plugins/item-data");
  const { legacyAppStorageFile } = await import("@/lib/apps/app-storage");
  return [itemDataDir(itemId), legacyAppStorageFile(itemId)];
}

/** Does the item have stored data? (The uninstall dialog offers to delete it.) */
export async function itemHasData(itemId: string): Promise<boolean> {
  const { pathExists } = await import("@/os/path-exists");
  for (const p of await itemDataPaths(itemId)) if (await pathExists(p)) return true;
  return false;
}

async function deleteItemData(itemId: string): Promise<string[]> {
  const { promises: fs } = await import("fs");
  const warnings: string[] = [];
  for (const p of await itemDataPaths(itemId)) {
    try {
      await fs.rm(p, { recursive: true, force: true });
    } catch (err) {
      const warning = `${itemId}: its data at ${p} could not be deleted: ${(err as Error).message}`;
      logger().error(COMPONENT, warning, err);
      warnings.push(warning);
    }
  }
  return warnings;
}

/** Uninstall the user's OWN item and delete its files (035 FR-013). A
 *  marketplace item has nothing to purge: its content belongs to the
 *  marketplace, and removing that marketplace is the equivalent operation. */
export async function purgeItem(itemId: string, opts: { deleteData?: boolean } = {}): Promise<UninstallResult> {
  const { getInstalledItem } = await import("./installed");
  const item = await getInstalledItem(itemId);
  if (item && item.origin !== "local") {
    throw new Error(
      `"${itemId}" comes from marketplace "${item.marketplaceId ?? "unknown"}" — there is nothing to purge. ` +
        `Uninstall it, or remove the marketplace.`,
    );
  }
  const result: UninstallResult = item ? await uninstallItem(itemId, opts) : { warnings: [], keptAgents: [] };
  const { deleteAuthoredItem } = await import("@/lib/apps/store");
  await deleteAuthoredItem(itemId);
  return result;
}
