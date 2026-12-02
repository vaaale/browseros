import "server-only";
import path from "path";
import { listInstalledItems, itemLinkPath } from "./installed";
import { itemHasData } from "./uninstall";
import { getItemDisplayName } from "@/lib/marketplace/item-manifest";
import { itemAgentCopies } from "@/system/marketplace/install/bundledAssets";
import { readPluginManifestAt } from "@/lib/bos-plugins/manifest";
import type { PluginUse } from "@/lib/bos-plugins/types";
import { logger } from "@/lib/logging";

// Installed state, as the shared scanner sees it (035) — the read surface
// behind GET /api/items for item shapes that have no registry of their own: an
// app lands in /api/apps and a service in /api/services, but a PLUGIN-only item
// (a voice engine, an integration) was invisible everywhere, so it looked
// uninstalled while being perfectly installed and active. Was the route's own
// logic until 065.

export interface InstalledItemView {
  id: string;
  name: string;
  description: string;
  version?: string;
  facets: string[];
  origin: "local" | "marketplace";
  marketplaceId?: string;
  broken: boolean;
  /** It has stored data — what "Also delete this item's data" would remove. */
  hasData: boolean;
  /** How many agents it brought into data/agents (057) — uninstall removes
   *  them, except the ones the user edited. */
  agents: number;
  /** What its plugin declares it uses (065 FR-009) — shown, not toggled. */
  uses: PluginUse[];
}

interface PluginMeta {
  name?: string;
  description?: string;
  version?: string;
  uses: PluginUse[];
}

/** A plugin's own manifest, through the one reader: the best name we have for
 *  a plugin-only item, and its declarations. One item's manifest must not fail
 *  the whole list, so an unreadable one is logged and the item listed by id
 *  with no declarations — which is also the truth about what it runs: the
 *  loader reads the same manifest the same way, so that plugin did not load
 *  (its failure is in Settings → Hooks). */
async function pluginMeta(id: string): Promise<PluginMeta> {
  try {
    const { manifest, uses } = await readPluginManifestAt(path.join(itemLinkPath(id), "plugin"), id);
    return { name: manifest.name, description: manifest.description, version: manifest.version, uses };
  } catch (err) {
    logger().warn("items.api", `could not read the plugin manifest of ${id}`, { error: (err as Error).message });
    return { uses: [] };
  }
}

export async function listInstalledItemViews(): Promise<InstalledItemView[]> {
  const items = await listInstalledItems();
  return Promise.all(
    items.map(async (i) => {
      const meta: PluginMeta = i.facets.plugin && !i.broken ? await pluginMeta(i.id) : { uses: [] };
      return {
        id: i.id,
        // The one display-name rule: the catalog's name, else what the item's
        // own manifests call it (its plugin's included), else the title-cased
        // id. A plugin manifest's name used to win over a curated catalog's.
        name: await getItemDisplayName(i),
        description: meta.description ?? "",
        version: meta.version,
        facets: Object.entries(i.facets).filter(([, present]) => present).map(([facet]) => facet),
        origin: i.origin,
        marketplaceId: i.marketplaceId,
        broken: i.broken,
        hasData: await itemHasData(i.id),
        agents: (await itemAgentCopies(i.id, { edited: false })).length,
        uses: meta.uses,
      };
    }),
  );
}
