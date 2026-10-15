import "server-only";
import { promises as fs } from "node:fs";
import path from "node:path";
import { dataDir } from "@/os/data-dir";
import { writeFileAtomic } from "@/os/atomic-write";
import type { InstalledItem } from "@/system/items/installed";
import { validateManifest, type MarketplaceManifest } from "./schema";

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
// Trade-off: for the LOCAL marketplace, client.ts's readManifest() runs a full
// reconciliation (discovers new items, prunes vanished ones, commits) before
// reading; this module reads user-apps/marketplace.json as-is. That's fine
// here — both lookups below were already best-effort with a graceful
// id-derived fallback, so an unreconciled manifest just means a temporarily
// plainer name until something else (e.g. opening the Marketplace app)
// reconciles it — never a hard failure.

const LOCAL_MARKETPLACE_ID = "user-apps";
const MANIFEST_FILE = "marketplace.json";

const cloneDir = (id: string) => (id === LOCAL_MARKETPLACE_ID ? path.join(dataDir(), "user-apps") : path.join(dataDir(), "marketplace", id));

function toDisplayName(slug: string): string {
  return slug.split(/[-_]/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

async function readManifestRaw(id: string, dir?: string): Promise<MarketplaceManifest | null> {
  try {
    const raw = await fs.readFile(path.join(dir ?? cloneDir(id), MANIFEST_FILE), "utf8");
    return validateManifest(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** An installed item's human display name, resolved from its source manifest
 *  (local `user-apps` or the marketplace it was cloned from). Falls back to a
 *  title-cased version of the item id if the source manifest is unreadable —
 *  e.g. the marketplace it came from was since removed while the item stays
 *  installed. Never throws.
 *
 *  `manifestDir` overrides WHICH checkout's manifest is read, for an item found
 *  in a branch-coupled clone rather than in `data/user-apps` (item-stores.ts).
 *  Base's manifest has never heard of an app created on a branch, so without
 *  this the name silently degrades to the title-cased id. */
export async function getItemDisplayName(item: InstalledItem, manifestDir?: string): Promise<string> {
  const manifest = await readManifestRaw(item.marketplaceId ?? LOCAL_MARKETPLACE_ID, manifestDir);
  const entry = manifest?.items.find((i) => i.id === item.id);
  return entry?.name?.trim() || toDisplayName(item.id);
}

/** The id/provenance an item's catalog entry is looked up by. Narrowed from
 *  InstalledItem so a caller that has only an id (an item whose install symlink
 *  is gone) can still ask — it just reads the local catalog. */
export type ItemRef = Pick<InstalledItem, "id" | "marketplaceId">;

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
  const manifest = await readManifestRaw(item.marketplaceId ?? LOCAL_MARKETPLACE_ID, manifestDir);
  const icon = manifest?.items.find((i) => i.id === item.id)?.app?.icon;
  return typeof icon === "string" && icon.trim() ? icon : undefined;
}

/**
 * Record a DECLARED icon for an item in the user's own catalog
 * (`user-apps/marketplace.json`), so authoring an app can still change its icon
 * now that the catalog is what the desktop resolves from.
 *
 * A MERGE of one field into an existing entry, never a regeneration
 * (034 FR-003): if the manifest or the entry does not exist yet, this does
 * nothing — `reconcileLocalManifest()` creates the entry later and seeds its
 * icon from the item's own `app.json`, which reaches the same value. Nothing is
 * committed here; the caller (`installItem`) commits the item and its manifest
 * together.
 *
 * `root` scopes the write to a FEATURE BRANCH's data clone, exactly as every
 * other write in an `installItem()` call does.
 */
export async function setLocalItemAppIcon(id: string, icon: string, root?: string): Promise<void> {
  const dir = root ? path.join(root, "user-apps") : cloneDir(LOCAL_MARKETPLACE_ID);
  const file = path.join(dir, MANIFEST_FILE);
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
 *  the user's own `user-apps`, or the source marketplace's display name.
 *  Falls back to the raw marketplace id if its manifest can no longer be
 *  read (e.g. the marketplace was removed while the item stayed installed),
 *  or to "unknown" for `deriveOrigin()`'s untrusted-symlink fallback (origin
 *  "marketplace" with no marketplaceId at all) — that case must never read as
 *  "local", which `!item.marketplaceId` alone would have wrongly implied. */
export async function getItemOriginLabel(item: InstalledItem): Promise<string> {
  if (item.origin === "local") return "local";
  if (!item.marketplaceId) return "unknown";
  const manifest = await readManifestRaw(item.marketplaceId);
  return manifest?.name || item.marketplaceId;
}
