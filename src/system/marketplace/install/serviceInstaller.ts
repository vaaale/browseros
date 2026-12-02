import "server-only";
import path from "path";
import { logger } from "@/lib/logging";
import { installItemLink, uninstallItemLink } from "./symlinkManager";
import { itemLinkPath } from "@/system/items/installed";
import { validateManifest, readServiceManifest } from "@/core/service/manifestValidator";
import { serviceRegistry } from "@/core/service/ServiceRegistry";
import { toolBridge } from "@/lib/agent/tool-bridge";
import type { ServiceManifest } from "@/core/service/types";

const COMPONENT = "services.installer";

/**
 * Install a service item: create the single dataDir()/system/<id> symlink (which
 * also seeds dataDir()/system/config/<id>), validate the manifest through it,
 * register the service, and notify the Settings UI. Atomic — any failure after
 * the symlink rolls it back so a bad install never lingers.
 *
 * `itemPath` is the item's real location — a marketplace clone under
 * dataDir()/marketplace/<mktId>/items/<id>/, or dataDir()/user-marketplaces/<m>/items/<id>/.
 * It is NEVER copied (035 FR-001); the symlink points straight at it.
 */
export async function installService(itemPath: string, serviceId?: string): Promise<ServiceManifest> {
  const id = serviceId ?? path.basename(itemPath);
  const registry = serviceRegistry();

  await installItemLink(itemPath, id);

  try {
    // Read the manifest THROUGH the install symlink, so what we validate is
    // exactly what the rest of BOS will resolve.
    const installedServicesDir = path.join(itemLinkPath(id), "services");
    const manifest = await readServiceManifest(installedServicesDir);
    if (manifest.id !== id) {
      throw new Error(`service.json id "${manifest.id}" does not match item id "${id}"`);
    }

    const result = await validateManifest(manifest, installedServicesDir);
    if (!result.valid) {
      throw new Error(`Invalid service manifest for "${id}": ${result.errors.join("; ")}`);
    }

    registry.registerInstalled(id, manifest, itemPath);
    registry.emit({ type: "service:installed", id });
    logger().info(COMPONENT, "service.installed", { id, itemPath });

    // Auto-start the freshly installed service. Failures here are logged but
    // do NOT roll back the install — same per-service tolerance startAll()
    // applies at boot (CH-007). A crash-looping service stays registered so
    // the user can inspect logs / edit config from Settings.
    try {
      const { serviceManager } = await import("@/core/service/ServiceManager");
      await serviceManager().start(id);
    } catch (err) {
      logger().warn(COMPONENT, "service.autostart-failed", { id, error: (err as Error).message });
    }

    return manifest;
  } catch (err) {
    logger().error(COMPONENT, "service.install-failed", err, { id, itemPath });
    // The rollback failing must not replace the install's own error, but it
    // leaves a link behind, so it is reported with its cause too.
    try {
      await uninstallItemLink(id);
    } catch (rollbackErr) {
      logger().error(COMPONENT, "service.install-rollback-failed: the item link stays", rollbackErr, { id });
    }
    throw err;
  }
}

/**
 * Remove an item's SERVICE FACET: stop it if running, drop it from the
 * registry and its tools from the agent. One step of THE uninstall
 * (`uninstallItem`, src/system/items/uninstall.ts), never an uninstall of its
 * own: the item link is removed by that function, after the item's consent is
 * revoked (057 design §3.5) — this used to remove the link itself, before the
 * revoke, and DELETE /api/services called it as a second uninstall that never
 * unloaded the item's plugin or revoked its consent.
 *
 * It never touches the item's source, and it KEEPS dataDir()/system/config/<id>/
 * so a reinstall preserves the user's settings (035 FR-003/FR-004).
 */
export async function removeServiceFacet(serviceId: string): Promise<void> {
  const registry = serviceRegistry();

  const { serviceManager } = await import("@/core/service/ServiceManager");
  const manager = serviceManager();
  const status = manager.getStatus(serviceId);
  if (status === "running" || status === "restarting") {
    await manager.stop(serviceId);
  }

  registry.unregisterInstalled(serviceId);
  // 039-service-tool-exposure: belt-and-suspenders — stop() above already
  // unregisters a running service's tools, but this covers an already-stopped
  // service (which stop() never touches) so no stale tool ever survives an
  // uninstall (FR-006). No-op if the service had none.
  toolBridge().unregisterOwner({ kind: "service", id: serviceId });
  registry.emit({ type: "service:uninstalled", id: serviceId });

  logger().info(COMPONENT, "service.removed", { id: serviceId });
}
