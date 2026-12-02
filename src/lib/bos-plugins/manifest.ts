import "server-only";
import path from "path";
import { readJsonFile } from "@/os/json-file";
import { readEmits } from "@/lib/associations/declarations";
import { PLUGIN_USES, isPluginUse, type BosPluginManifest, type PluginUse } from "./types";

// THE reader of an item's `plugin/bos-plugin.json` (065 D-5) — the loader, the
// install's input check, /api/items, and the install and sync consent all go
// through it, so the SDK gate, the consent dialogs and Settings → Apps cannot
// disagree about what an item's plugin is or declares. (`declaredItemName`
// reads only its `name`, for display, and stays where it is.)

const VOCABULARY = () => Object.keys(PLUGIN_USES).map((u) => JSON.stringify(u)).join(", ");

/** The manifest's `uses` declarations (FR-009). Absent: `[]`. Anything but a
 *  list of known declarations is an error naming `where` and the vocabulary —
 *  an author's typo fails the install or the load, not the first call.
 *  Duplicates collapse. Pure. */
export function pluginUsesOf(raw: unknown, where: string): PluginUse[] {
  const uses = raw && typeof raw === "object" ? (raw as { uses?: unknown }).uses : undefined;
  if (uses === undefined) return [];
  if (!Array.isArray(uses)) {
    throw new Error(`${where}: "uses" must be a list of declarations (known: ${VOCABULARY()}), not ${JSON.stringify(uses)}`);
  }
  const out: PluginUse[] = [];
  uses.forEach((u, i) => {
    if (!isPluginUse(u)) throw new Error(`${where}: uses[${i}] ${JSON.stringify(u)} is not a known declaration (known: ${VOCABULARY()})`);
    if (!out.includes(u)) out.push(u);
  });
  return out;
}

/** A parsed manifest, judged: it must name `itemId`, and its `uses` must be
 *  known. `where` names the file in every error. */
export function checkPluginManifest(raw: unknown, itemId: string, where: string): { manifest: BosPluginManifest; uses: PluginUse[] } {
  const manifest = raw as BosPluginManifest | undefined;
  if (!manifest || typeof manifest !== "object" || !manifest.id) throw new Error(`plugin manifest ${where} has no id`);
  if (manifest.id !== itemId) {
    throw new Error(
      `plugin manifest id "${manifest.id}" does not match its item "${itemId}" (${where}) — ` +
        `an item's plugin is loaded under its item's id; change its id to "${itemId}"`,
    );
  }
  const uses = pluginUsesOf(raw, where);
  const emits = readEmits(manifest.emits, where);
  return { manifest: { ...manifest, uses, ...(emits.length ? { emits } : {}) }, uses };
}

/** `<pluginDir>/bos-plugin.json`, judged. A missing file is an error: the item
 *  has a plugin facet, so it must have a manifest. */
export async function readPluginManifestAt(pluginDir: string, itemId: string): Promise<{ manifest: BosPluginManifest; uses: PluginUse[] }> {
  const manifestPath = path.join(pluginDir, "bos-plugin.json");
  const raw = await readJsonFile(manifestPath, `plugin manifest ${manifestPath}`);
  if (raw === undefined) throw new Error(`item "${itemId}" has no plugin manifest at ${manifestPath}`);
  return checkPluginManifest(raw, itemId, manifestPath);
}
