// What an item update did (src/system/items/update.ts), and the one way of
// saying it. Framework-free on purpose: the server puts the sentence in a
// Pull's answer, and the Marketplace app builds its sync notice from it — two
// surfaces, one wording.

import type { BundledAssetConflict } from "@/system/marketplace/install/bundledAssets";

export interface ItemUpdateResult {
  /** Installed items whose plugin was reloaded with the new code. */
  reloaded: string[];
  /** Installed items whose new plugin code failed to load — each stays
   *  installed, its failure recorded for Settings → Hooks. */
  reloadFailures: { itemId: string; error: string }[];
  /** Installed items whose bundled agents/skills the update could not simply
   *  replace (068 A-1): a copy the user edited is a conflict (queued for
   *  Settings → Agents, as an install's), a seed that could not finish a
   *  failure. Empty when every changed item's assets were updated. */
  assets: { itemId: string; conflicts: BundledAssetConflict[]; failures: string[] }[];
}

/** Nothing hosted, or nothing moved. */
export function noItemUpdate(): ItemUpdateResult {
  return { reloaded: [], reloadFailures: [], assets: [] };
}

/** The sentences that need the user: new code that failed to load, agents
 *  they edited that were left alone, agents that could not be seeded. Empty
 *  when the update needs nothing from them. */
export function describeItemUpdate(result: ItemUpdateResult): string {
  const waiting = result.assets.reduce((n, a) => n + a.conflicts.length, 0);
  const seedFailures = result.assets.filter((a) => a.failures.length).map((a) => `${a.itemId} (${a.failures.join("; ")})`);
  return [
    result.reloadFailures.length
      ? `New code failed to load: ${result.reloadFailures.map((f) => `${f.itemId} (${f.error})`).join("; ")} — see Settings → Hooks.`
      : "",
    waiting ? `${waiting} bundled agent${waiting === 1 ? "" : "s"} you changed ${waiting === 1 ? "was" : "were"} not updated — decide in Settings → Agents.` : "",
    seedFailures.length ? `Bundled agents could not be updated: ${seedFailures.join("; ")}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** Did the update leave something the user must act on? */
export function itemUpdateNeedsAttention(result: ItemUpdateResult): boolean {
  return describeItemUpdate(result) !== "";
}
