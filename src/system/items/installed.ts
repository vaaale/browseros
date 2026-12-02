import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { dataDir, canonicalDataDir } from "@/os/data-dir";
import { WRITABLE_DIR } from "@/lib/marketplace/writable";
import { orAbsent, pathExists } from "@/os/path-exists";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { itemSpecFolder } from "./spec-folder";
import { declaresMethodTools } from "./origin-opt-in";

/**
 * The installed-item registry (035-install-by-symlink).
 *
 * Installed state is ONE symlink per item:
 *
 *   dataDir()/system/<item-id>  ->  dataDir()/marketplace/<mktId>/items/<item-id>
 *                                or dataDir()/user-marketplaces/<mktId>/items/<item-id>
 *
 * Facets are found by a depth-2 scan: depth 1 enumerates the symlinks, depth 2
 * looks inside each item for `app/`, `services/service.json`, `plugin/bos-plugin.json`,
 * `spec/` (or the folder holding its `spec-store.json`, 087), `docs/`, `method/method.json`. (There is no `hooks/` facet: an item's
 * hooks come from its plugin, `sdk.registerHooks` — 057.)
 *
 * This is the ONLY implementation of that scan. The app registry, the service
 * registry and the plugin loader all consume it (FR-007). Three subsystems
 * independently scanning the install root is precisely how the previous
 * divergence arose — the service registry scanned the user's marketplace flat while the
 * marketplace client scanned `items/`, and they silently disagreed about what
 * existed. One scanner, one truth.
 */

/** Reserved: dataDir()/system/config/ shares the flat namespace with item symlinks. */
export const RESERVED_ITEM_IDS = new Set(["config"]);

/** `root` overrides the data root for a write that belongs to a FEATURE BRANCH:
 *  on base that is the branch's data clone, not this process's live root (see
 *  lib/devharness/branch-data-root.ts). It defaults to `dataDir()`, so every
 *  read path and every unbranded write is unchanged. */
export const systemRoot = (root?: string) => path.join(root ?? dataDir(), "system");
/** The single symlink that records "this item is installed". */
export const itemLinkPath = (id: string, root?: string) => path.join(systemRoot(root), id);
/** BOS-owned mutable config, seeded from the item's defaults at install. */
export const itemConfigDir = (id: string, root?: string) => path.join(systemRoot(root), "config", id);

/**
 * An item path reduced to its PROVENANCE — the part that identifies where the
 * item comes from, independent of which data root it sits in:
 * `user-marketplaces/<mktId>/items/<id>` or `marketplace/<mktId>/items/<id>`.
 *
 * Install collisions must be judged on this, not on absolute paths. A feature
 * branch's data clone inherits base's `system/<id>` symlinks verbatim, and they
 * are ABSOLUTE — so the clone's link for an already-installed item points back
 * into base. Comparing absolute paths then reads "same item, pre-branch copy"
 * as "installed from a different source" and refuses the install outright,
 * which made updating ANY already-installed item on a feature branch
 * impossible: uninstalling in base could not clear it either, because the
 * clone keeps its own copy of the link.
 *
 * A genuine conflict — the same id offered by a different marketplace — still
 * differs in this key and is still refused.
 */
export function itemProvenanceKey(absItemPath: string, roots: string[]): string {
  for (const root of roots) {
    if (!root) continue;
    const rel = path.relative(root, absItemPath);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel.split(path.sep).join("/");
  }
  // Not under any known data root — compare absolutely rather than guessing.
  return path.resolve(absItemPath);
}

export interface ItemFacets {
  app: boolean;
  service: boolean;
  plugin: boolean;
  spec: boolean;
  /** `docs/usage/**` + `docs/dev/**` — the item's own documentation, overlaid
   *  into the Docs app's tree by @/lib/docs/store (no second symlink). */
  docs: boolean;
  /** 045 FR-012: `method/method.json` — a spec-framework pack. Discovered by
   *  the same depth-2 scan as every other facet; nothing is copied (035). */
  method: boolean;
  /** Its method declares `tools` (082): programs `run_command` puts on PATH for
   *  every run the method applies to. Code, so the consent policy asks about
   *  it like a plugin (src/system/items/origin-opt-in.ts). */
  tools: boolean;
}

export interface InstalledItem {
  id: string;
  /** Absolute, symlink-resolved path to the item directory. */
  itemPath: string;
  facets: ItemFacets;
  /** Derived from where the symlink resolves — never stored (FR-009). */
  origin: "local" | "marketplace";
  /** The marketplace it lives in — one of the user's own (`origin: "local"`)
   *  or a registered one. Absent only for an item installed from somewhere
   *  unexpected. */
  marketplaceId?: string;
  /** True when the symlink target no longer exists. Reported, never dropped. */
  broken: boolean;
}

const isCode = (err: unknown, ...codes: string[]) => codes.includes((err as NodeJS.ErrnoException).code ?? "");

/** An item directory's facets — THE facet rule. Install, boot and the consent
 *  check all read it, so they cannot disagree about what an item ships (057
 *  ADR-5). */
export async function readItemFacets(itemPath: string): Promise<ItemFacets> {
  const [app, service, plugin, spec, docs, method] = await Promise.all([
    // An app is `app/` — either an index.html or just an app.json, the latter
    // being a plugin-served app whose files are served by its plugin.
    pathExists(path.join(itemPath, "app")),
    pathExists(path.join(itemPath, "services", "service.json")),
    pathExists(path.join(itemPath, "plugin", "bos-plugin.json")),
    // Wherever the item keeps them (087): `spec/`, or its method's own folder.
    itemSpecFolder(itemPath).then((folder) => pathExists(path.join(itemPath, folder))),
    pathExists(path.join(itemPath, "docs")),
    // Keyed on the MANIFEST, not the directory: a `method/` folder with no
    // method.json is an authoring mistake, and treating it as a pack would
    // register a descriptor that cannot be read.
    pathExists(path.join(itemPath, "method", "method.json")),
  ]);
  return { app, service, plugin, spec, docs, method, tools: method && (await methodDeclaresTools(itemPath)) };
}

/** Whether the item's `method/method.json` declares `tools`. A manifest that
 *  is not JSON answers TRUE: it is asked about rather than trusted, and its
 *  registration (installMethodPack) then fails naming the damage. */
async function methodDeclaresTools(itemPath: string): Promise<boolean> {
  const text = await orAbsent(fs.readFile(path.join(itemPath, "method", "method.json"), "utf8"));
  if (text === undefined) return false;
  const parsed = parseJsonOrUndefined(text);
  return parsed === undefined ? true : declaresMethodTools(parsed);
}

/**
 * Where an item's symlink resolves determines its provenance (FR-009) — nothing
 * is persisted. `user-marketplaces/<m>/items/<id>` is the user's own work, in
 * their marketplace `m` (071); anything under `marketplace/<m>/items/<id>` came
 * from the registered marketplace `m`.
 *
 * Judged against this process's data root AND canonical data: a preview's data
 * clone keeps its base's absolute install links for every marketplace the
 * branch does not couple, so from a preview those links point into canonical
 * data — and are still the user's own.
 */
export function deriveItemOrigin(resolved: string): { origin: "local" | "marketplace"; marketplaceId?: string } {
  for (const root of new Set([dataDir(), canonicalDataDir()])) {
    for (const [dir, origin] of [[WRITABLE_DIR, "local"], ["marketplace", "marketplace"]] as const) {
      const rel = path.relative(path.join(root, dir), resolved);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      const [marketplaceId] = rel.split(path.sep);
      return { origin, ...(marketplaceId ? { marketplaceId } : {}) };
    }
  }
  // Installed from somewhere unexpected — treat as untrusted.
  return { origin: "marketplace" };
}

/** One installed item's provenance, without the full scan — what a route that
 *  serves the item's files asks on every request. `null`: nothing is installed
 *  under that id. Resolved as `listInstalledItems` resolves it; a real
 *  directory where the link should be (a pre-035 leftover the scanner calls
 *  foreign) is never the user's own. */
export async function installedItemOrigin(id: string): Promise<InstalledItem["origin"] | null> {
  const link = itemLinkPath(id);
  let target: string;
  try {
    target = await fs.readlink(link);
  } catch (err) {
    if (isCode(err, "ENOENT")) return null;
    if (isCode(err, "EINVAL")) return "marketplace";
    throw err;
  }
  return deriveItemOrigin(path.resolve(path.dirname(link), target)).origin;
}

/** Every installed item, with its facets and derived provenance. */
export async function listInstalledItems(dataRoot?: string): Promise<InstalledItem[]> {
  const root = systemRoot(dataRoot);
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (err) {
    // No system/ directory yet: nothing is installed. Anything else — a
    // permission or I/O error — is not "nothing installed".
    if (isCode(err, "ENOENT")) return [];
    throw err;
  }
  const items: InstalledItem[] = [];

  for (const entry of entries) {
    if (RESERVED_ITEM_IDS.has(entry.name)) continue;
    const link = path.join(root, entry.name);

    // Resolve the link ourselves rather than trusting Dirent: an install is a
    // symlink, so readdir reports DT_LNK, and a broken one must still surface.
    let target: string;
    try {
      target = await fs.readlink(link);
    } catch (err) {
      // EINVAL: not a symlink. Pre-035 layouts had real directories here
      // (`app/`, `services/`); the migration removes them, so anything left is
      // foreign. ENOENT: removed while we scanned.
      if (isCode(err, "EINVAL", "ENOENT")) continue;
      throw err;
    }
    const itemPath = path.resolve(path.dirname(link), target);
    const broken = !(await pathExists(itemPath));

    items.push({
      id: entry.name,
      itemPath,
      facets: broken
        ? { app: false, service: false, plugin: false, spec: false, docs: false, method: false, tools: false }
        : await readItemFacets(itemPath),
      ...deriveItemOrigin(itemPath),
      broken,
    });
  }
  return items;
}

/** One installed item, or null. `dataRoot` scopes the lookup to a FEATURE
 *  BRANCH's data clone instead of the live root — an install targeting a branch
 *  must collision-check against what is installed THERE, not in base. */
export async function getInstalledItem(id: string, dataRoot?: string): Promise<InstalledItem | null> {
  return (await listInstalledItems(dataRoot)).find((i) => i.id === id) ?? null;
}

/** Is `system/<id>` an install link? A real directory there is not one (a
 *  pre-035 leftover); anything other than "no link" is an error. */
export async function isItemInstalled(id: string): Promise<boolean> {
  try {
    await fs.readlink(itemLinkPath(id));
    return true;
  } catch (err) {
    if (isCode(err, "ENOENT", "EINVAL")) return false;
    throw err;
  }
}

/** Installed items sourced from a given marketplace — used to refuse its removal (FR-012). */
export async function itemsFromMarketplace(marketplaceId: string): Promise<InstalledItem[]> {
  return (await listInstalledItems()).filter((i) => i.marketplaceId === marketplaceId);
}
