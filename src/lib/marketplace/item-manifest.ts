import "server-only";
import { promises as fs } from "node:fs";
import path from "node:path";
import { dataDir } from "@/os/data-dir";
import { pathExists } from "@/os/path-exists";
import { writableRoot, marketplaceOfItem } from "./writable";
import { writeFileAtomic } from "@/os/atomic-write";
import type { InstalledItem } from "@/system/items/installed";
import { validateManifest, type MarketplaceManifest } from "./schema";
import { readJsonFile } from "@/os/json-file";
import { logger } from "@/lib/logging";

// A lightweight counterpart to marketplace/client.ts's readManifest() (028) —
// used ONLY for the best-effort item metadata lookups below, plus the one
// narrow icon merge `installItem()` needs (setLocalItemAppIcon). Kept as
// its own module, deliberately independent of client.ts, so item-stores.ts
// (a Specs-layer file) can read an item's display name/origin without
// statically importing client.ts — that edge used to close a real circular-
// dependency chain: client.ts -> spec-mount.ts (for userSpecRoot) ->
// os/fs/spec-fs.ts -> stores.ts (for STORE_MANIFEST) -> item-stores.ts ->
// back to client.ts. This module has no such path back to stores.ts.
//
// Trade-off: for the user's OWN marketplaces, client.ts's readManifest() runs a
// full reconciliation (discovers new items, prunes vanished ones, commits)
// before reading; this module reads their marketplace.json as-is. That's fine
// here — both lookups below were already best-effort with a graceful
// id-derived fallback, so an unreconciled manifest just means a temporarily
// plainer name until something else (e.g. opening the Marketplace app)
// reconciles it — never a hard failure.

const MANIFEST_FILE = "marketplace.json";

/** Where an item's catalog lives: the root of the marketplace it came from —
 *  one of the user's own (`user-marketplaces/<id>`, 071) or a registered clone
 *  (`marketplace/<id>`). Their ids share one namespace (071 FR-012), so an id
 *  is unambiguous; `origin`, when the caller has it, saves the look. An item
 *  known only by its id is looked up where it lives. Null: nowhere to read. */
async function catalogDir(item: ItemRef): Promise<string | null> {
  if (item.marketplaceId) {
    const own = path.join(writableRoot(), item.marketplaceId);
    if (item.origin === "local" || (item.origin === undefined && (await pathExists(own)))) return own;
    return path.join(dataDir(), "marketplace", item.marketplaceId);
  }
  return (await marketplaceOfItem(item.id))?.root ?? null;
}

/** "my-cool-widget" → "My Cool Widget": the name of last resort for an item
 *  (or a skill) nothing names. */
export function titleCaseItemId(slug: string): string {
  return slug.split(/[-_]/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

/** The catalog, or null when it cannot be used. Its callers only DISPLAY what
 *  it says (an item's name, icon, origin label) and fall back to a derived
 *  value, so a catalog that is missing — the marketplace was removed while the
 *  item stayed installed — is quietly null. One that exists but cannot be read
 *  is null too (a display must not fail), but logged: it is a real problem. */
async function readManifestRaw(item: ItemRef, dir?: string): Promise<MarketplaceManifest | null> {
  const root = dir ?? (await catalogDir(item));
  if (!root) return null;
  const file = path.join(root, MANIFEST_FILE);
  try {
    const parsed = await readJsonFile(file, `marketplace catalog ${file}`);
    return parsed === undefined ? null : validateManifest(parsed);
  } catch (err) {
    logger().warn("marketplace", `could not read marketplace catalog ${file}`, { error: (err as Error).message });
    return null;
  }
}

/** An installed item's human display name, resolved from its source manifest
 *  (the user's own marketplace it lives in, or the one it was cloned from). Falls back to a
 *  title-cased version of the item id if the source manifest is unreadable —
 *  e.g. the marketplace it came from was since removed while the item stays
 *  installed. Never throws.
 *
 *  `manifestDir` overrides WHICH checkout's manifest is read, for an item found
 *  in a branch-coupled clone rather than in base (item-stores.ts).
 *  Base's manifest has never heard of an app created on a branch, so without
 *  this the name silently degrades to the title-cased id. */
export async function getItemDisplayName(item: InstalledItem, manifestDir?: string): Promise<string> {
  const manifest = await readManifestRaw(item, manifestDir);
  const entry = manifest?.items.find((i) => i.id === item.id);
  // The catalog entry is curated and wins. Without one — an item of the user's the
  // catalog has not been listed since, a marketplace that was removed — the
  // item is called what its own files call it, as the scan would seed it.
  return entry?.name?.trim() || (await declaredItemName(item.itemPath)) || titleCaseItemId(item.id);
}

/** The facet manifests that may name an item, the strongest first. */
const NAMING_MANIFESTS = ["app/app.json", "services/service.json", "plugin/bos-plugin.json"];

/** What an item's own manifests call it — `app/app.json`'s `name`, else
 *  `services/service.json`'s, else `plugin/bos-plugin.json`'s — or undefined.
 *  THE rule: the scan of the user's own marketplace seeds a catalog entry with it, and a display
 *  without an entry uses it. A manifest that is damaged names nothing here
 *  (logged); the item's own listing reports it. */
export async function declaredItemName(itemDir: string): Promise<string | undefined> {
  for (const rel of NAMING_MANIFESTS) {
    const file = path.join(itemDir, rel);
    let manifest: unknown;
    try {
      manifest = await readJsonFile(file, rel);
    } catch (err) {
      logger().warn("marketplace", `could not read ${file} for the item's name`, { error: (err as Error).message });
      continue;
    }
    const name = (manifest as { name?: unknown } | undefined)?.name;
    if (typeof name === "string" && name.trim()) return name.trim();
  }
  return undefined;
}

/** The id/provenance an item's catalog entry is looked up by. Narrowed from
 *  InstalledItem so a caller that has only an id (an item whose install symlink
 *  is gone) can still ask — the item is then looked up where it lives. */
export type ItemRef = Pick<InstalledItem, "id" | "marketplaceId"> & { origin?: InstalledItem["origin"] };

/**
 * The lucide icon name an installed item's SOURCE CATALOG declares for its app
 * facet, or undefined if the catalog (or the entry, or the icon) is unreadable.
 *
 * This is the record the install path applies — marketplace/client.ts passes
 * `item.app.icon` into `installItemApp()` — and installs persist nothing
 * (035 FR-001/FR-009), so it is also the record a RESTART has to resolve from.
 * Reading it anywhere else would recreate the split that made a marketplace
 * item's icon correct only until the next boot.
 */
export async function getItemAppIcon(item: ItemRef, manifestDir?: string): Promise<string | undefined> {
  const manifest = await readManifestRaw(item, manifestDir);
  const icon = manifest?.items.find((i) => i.id === item.id)?.app?.icon;
  return typeof icon === "string" && icon.trim() ? icon : undefined;
}

/**
 * Record a DECLARED icon for an item in the user's own catalog (the
 * `marketplace.json` of the marketplace it lives in), so authoring an app can still change its icon
 * now that the catalog is what the desktop resolves from.
 *
 * A MERGE of one field into an existing entry, never a regeneration
 * (034 FR-003): if the manifest or the entry does not exist yet, this does
 * nothing — `reconcileLocalManifest()` creates the entry later and seeds its
 * icon from the item's own `app.json`, which reaches the same value. Nothing is
 * committed here; the caller (`installItem`) commits the item and its manifest
 * together.
 *
 * `marketplaceRoot` is the marketplace `installItem()` writes the item into —
 * on a FEATURE BRANCH, its mount in the branch's data clone, exactly as every
 * other write in that call.
 */
export async function setLocalItemAppIcon(marketplaceRoot: string, id: string, icon: string): Promise<void> {
  const file = path.join(marketplaceRoot, MANIFEST_FILE);
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return; // no catalog yet — reconcile will seed it
    throw err;
  }
  // Parsed loosely, then re-serialized verbatim apart from the one field:
  // this file is the user's curated content and must survive round-tripping
  // through a writer that only knows about icons.
  const manifest = JSON.parse(raw) as { items?: { id?: string; app?: { icon?: string } }[] };
  const entry = manifest.items?.find((i) => i.id === id);
  if (!entry?.app || entry.app.icon === icon) return;
  entry.app.icon = icon;
  await writeFileAtomic(file, JSON.stringify(manifest, null, 2) + "\n");
}

/** Where an installed item came from, as a short human label — "local" for
 *  any of the user's own marketplaces, or the source marketplace's display name.
 *  Falls back to the raw marketplace id if its manifest can no longer be
 *  read (e.g. the marketplace was removed while the item stayed installed),
 *  or to "unknown" for `deriveOrigin()`'s untrusted-symlink fallback (origin
 *  "marketplace" with no marketplaceId at all) — that case must never read as
 *  "local", which `!item.marketplaceId` alone would have wrongly implied. */
export async function getItemOriginLabel(item: InstalledItem): Promise<string> {
  if (item.origin === "local") return "local";
  if (!item.marketplaceId) return "unknown";
  const manifest = await readManifestRaw(item);
  return manifest?.name || item.marketplaceId;
}
