import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { pathExists } from "@/os/path-exists";
import { logger } from "@/lib/logging/server-logger";

// Which folder of an item holds its specs (087) — THE rule, for every reader:
// the item scanner, the facet rule, the branch resolution, item creation, the
// catalog and spec adoption.
//
// The folder holding the item's spec-store manifest; without one, `spec/`. The
// data says where the specs are, as it does for a registered repository (the
// store is where its manifest is): an OpenSpec item keeps them in `openspec/`,
// beside its code, where OpenSpec's CLI looks. No method is consulted, so this
// low-level rule needs nothing registered — it runs at boot, before any method.

/** The default: where every item kept its specs before 087. */
export const DEFAULT_ITEM_SPEC_FOLDER = "spec";

/** `spec-store.json` — `STORE_MANIFEST` in lib/specs/stores.ts, which this
 *  layer does not import. */
const MANIFEST = "spec-store.json";

/** The name of the folder of `itemPath` that holds its specs. */
export async function itemSpecFolder(itemPath: string): Promise<string> {
  let entries: import("fs").Dirent[];
  try {
    entries = await fs.readdir(itemPath, { withFileTypes: true });
  } catch (err) {
    // No item folder (yet): it will get the default.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_ITEM_SPEC_FOLDER;
    throw err;
  }
  const marked: string[] = [];
  for (const e of entries) {
    if (e.isDirectory() && (await pathExists(path.join(itemPath, e.name, MANIFEST)))) marked.push(e.name);
  }
  if (marked.length === 0 || marked.includes(DEFAULT_ITEM_SPEC_FOLDER)) return DEFAULT_ITEM_SPEC_FOLDER;
  marked.sort();
  if (marked.length > 1) {
    // Two folders claiming the item's specs is a malformed item. Contained —
    // one item must not take the listing down — and said, with both names.
    logger().warn("items.spec-folder", "an item has more than one spec folder; the first is used", { itemPath, folders: marked });
  }
  return marked[0];
}
