import "server-only";
import { itemSpecFolder } from "@/system/items/spec-folder";
import path from "path";
import { promises as fs } from "fs";
import { pathExists } from "@/os/path-exists";
import { readJsonFile } from "@/os/json-file";
import type { InstalledItem } from "@/system/items/installed";
import { getItemDisplayName, getItemOriginLabel } from "@/lib/marketplace/item-manifest";
import { supervisorEnabled, supervisorBeginOrThrow, forgetBranch } from "@/lib/devharness/supervisor";
import { logger } from "@/lib/logging/server-logger";
import { STORE_MANIFEST, type SpecStore } from "./stores";
import { getBranchScope } from "./branch-scope";
import { listWritableMarketplaces, writableRoot } from "@/lib/marketplace/writable";

const COMPONENT = "specs.item-stores";

// Item-owned spec stores: EVERY item folder in EVERY one of the user's own
// marketplaces (`user-marketplaces/<m>/items/<id>`, 071) is discoverable as its
// own spec store, rooted at the item's `spec/` subfolder itself — NOT the
// item's top-level folder — so its `app/`/`services/`/`plugin/` siblings stay
// physically unreachable through spec-fs. This is a real filesystem jail, not a
// listing filter.
//
// No facet check gates this: an item with no `app/` and no `spec/` yet (e.g.
// a bare scaffold, or a marketplace clone with only a README so far) still
// gets a store here, just an empty one — spec-fs.writeFile() `mkdir -p`s the
// `spec/` folder on first save, so "nothing written yet" must not mean
// "invisible in Build Studio".
//
// The user's OWN items only, found by scanning their marketplaces DIRECTLY —
// deliberately NOT gated on install state (data/system/<id> symlink). An item
// lives in the user's git-tracked marketplace the moment it is cloned or
// created there; requiring it to also be installed before its spec becomes
// editable conflates two unrelated concerns. A registered read-only
// marketplace's items are excluded: editing them could never be committed
// (there is no user-owned branch on that repo).
//
// An item store's root is a subdirectory of its ALREADY-INITIALIZED
// marketplace repo, not a repo root of its own — store-git.ts's
// commitOnSave() accounts for that (commitScoped vs commitAll).
//
// Deliberately imports item-manifest.ts, NOT marketplace/client.ts: client.ts
// statically imports spec-mount.ts (for userSpecRoot), which reaches back into
// stores.ts (for STORE_MANIFEST) — since stores.ts imports THIS file, a static
// import of client.ts here would close a real circular-dependency chain.
// item-manifest.ts is a standalone, read-only module with no path back to
// stores.ts, purpose-built to break that cycle.

/** `item-<itemId>` rather than a colon-separated id: getSpecification()'s
 *  path sanitizer strips anything outside [a-zA-Z0-9._/-], which would
 *  silently mangle a `:` separator. */
export const ITEM_STORE_PREFIX = "item-";

/** The marketplace a branch is scoped to, mounted in that branch's data clone
 *  — or null when this branch has no such mount.
 *
 *  THE BUG THIS EXISTS FOR: an app being created is written to the branch's
 *  marketplace mount, because every `app_spec_*` write is refused without a
 *  branch. Discovery scanned only base, so a brand-new app — which by
 *  construction exists nowhere else yet — never appeared in Build Studio at
 *  all. The branch was real, the files were real, the agent reported success,
 *  and the tree was empty. Nothing errored: content was read through the branch
 *  while the SET of items came from base.
 *
 *  Null, not a throw, on every miss — item discovery is one part of a listing
 *  that must still serve the other stores. But never SILENTLY null: a branch
 *  that couples no marketplace (a `bos-core` or `repository` scope) is the
 *  normal case and logged at debug; anything else is a condition someone has to
 *  see, and carries its real cause. */
async function branchMarketplace(branch: string): Promise<{ id: string; root: string } | null> {
  // With no Supervisor there is no separate clone: the branch IS the base
  // checkout's current HEAD, so the canonical scan already sees its items.
  if (!branch || !supervisorEnabled()) return null;
  const scope = await getBranchScope(branch);
  if (scope?.kind !== "marketplace-item") {
    logger().debug(COMPONENT, "branch couples no marketplace; item discovery uses base only", { branch });
    return null;
  }
  // NO CACHE HERE. `supervisorBegin` memoises the branch's provisioning at the
  // seam every consumer shares, so this is one map lookup after the first call.
  // A second cache in this file was the first attempt and left the deployed
  // count unchanged at 48 mounts per tree render, because the other consumer
  // (spec-fs's branchItemStoreRoot) has its own path to the same call. Two
  // caches for one fact is also a second place to invalidate wrongly.
  let clone: string;
  try {
    clone = (await supervisorBeginOrThrow(branch)).dataDir;
  } catch (err) {
    logger().warn(COMPONENT, "could not reach the branch's data clone; item discovery uses base only", {
      branch,
      err: String(err),
    });
    return null;
  }
  if (!clone) {
    logger().warn(COMPONENT, "Supervisor returned no data clone; item discovery uses base only", { branch });
    return null;
  }
  const root = path.join(writableRoot(clone), scope.marketplaceId);
  if (await pathExists(root)) return { id: scope.marketplaceId, root };
  // Only the CLONE ITSELF vanishing means the location we remember is wrong;
  // that is a discarded branch, and the next call should resolve afresh.
  if (!(await pathExists(clone))) forgetBranch(branch);
  logger().warn(COMPONENT, "branch's marketplace is not mounted in its data clone", { branch, root });
  return null;
}

/** An item store's method binding, from `<item>/<spec folder>/spec-store.json`.
 *
 *  An item store is SYNTHESISED — it has no manifest of its own — so until this
 *  existed `store.method` was permanently undefined for every item and the
 *  binding chain could only ever land on the global default. The dropdown then
 *  showed a value it could not have read, which is worse than showing none.
 *
 *  The binding lives WITH the specs, inside the item's own `spec/` folder,
 *  rather than in BOS's per-install config: the method an item's specs are
 *  WRITTEN IN is a property of that content, so it must travel when the item is
 *  published and be identical for whoever installs it. Storing it per-install
 *  would let the same specs be read through a different framework on another
 *  machine. Only the BINDING is taken — an item's label and origin come from
 *  the item itself, and letting a stray manifest override them would be a way
 *  to spoof one item as another.
 *
 *  BOTH spellings, because the write side uses the other one. `setItemWorkflow`
 *  records `workflow` (051: a workflow supersedes a bare method) and this read
 *  only ever looked at `method` — so an item bound through Build Studio's own
 *  dialog wrote a key nothing read, and reported the global default forever
 *  after. The binding chain already resolves `workflow ?? method`
 *  (pipeline.ts); an item store simply never populated either one honestly. */
async function readItemBinding(itemPath: string, folder: string): Promise<{ workflow?: string; method?: string }> {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  // An item that has never been bound has no manifest at all — the common case,
  // and not an error (readJsonFile: absent → undefined).
  const file = path.join(itemPath, folder, STORE_MANIFEST);
  let m: { workflow?: unknown; method?: unknown } | undefined;
  try {
    m = (await readJsonFile(file, `item spec-store manifest ${file}`)) as typeof m;
  } catch (err) {
    // A damaged one must not remove the item from the sidebar — that reads as
    // the item being deleted (tests/specs/method-binding.test.ts) — so the item
    // stays listed, unbound, and the damage is logged with its cause: a
    // deliberate containment, never a silent "unbound".
    logger().warn(COMPONENT, "item spec-store manifest is unreadable; the item is listed unbound", { file, error: (err as Error).message });
    return {};
  }
  if (!m) return {};
  return { ...(str(m.workflow) ? { workflow: str(m.workflow) } : {}), ...(str(m.method) ? { method: str(m.method) } : {}) };
}

async function itemDirNames(root: string): Promise<string[]> {
  let entries: import("fs").Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (err) {
    // No items directory: no items. Anything else is not "no items".
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return entries.filter((e) => e.isDirectory()).map((e) => e.name);
}

/** Every item-owned spec store.
 *
 *  `branch` widens discovery to items that exist ONLY on that feature branch —
 *  an app being created, which cannot exist anywhere else yet. Base wins for an
 *  item present in both: its store is read exactly as before, so nothing about
 *  an installed item changes when a branch is active. (A rename made on the
 *  branch therefore still shows the base name until promote; that is a much
 *  smaller wrongness than the app not existing, and fixing it is a separate
 *  change to where item metadata is read from.)
 *
 *  Without a branch the base scan is the whole answer — a branch-only item is
 *  correctly absent, because off that branch the app genuinely does not exist. */
export async function listItemStores(branch?: string): Promise<SpecStore[]> {
  /** id -> the marketplace (base, or the branch's mount) it was found in.
   *  Base first, so it wins a collision. */
  const found = new Map<string, { marketplaceId: string; root: string }>();
  for (const mk of await listWritableMarketplaces()) {
    if (!mk.isRepo) continue;
    for (const name of await itemDirNames(path.join(mk.root, "items"))) {
      if (!found.has(name)) found.set(name, { marketplaceId: mk.id, root: mk.root });
    }
  }
  const onBranch = branch ? await branchMarketplace(branch) : null;
  if (onBranch) {
    for (const name of await itemDirNames(path.join(onBranch.root, "items"))) {
      if (!found.has(name)) found.set(name, { marketplaceId: onBranch.id, root: onBranch.root });
    }
  }
  const stores: SpecStore[] = [];

  for (const [name, { marketplaceId, root: marketplaceRoot }] of found) {
    const itemPath = path.join(marketplaceRoot, "items", name);
    // `spec/`, or the method's own folder (087: OpenSpec's `openspec/`).
    const folder = await itemSpecFolder(itemPath);
    const [app, spec] = await Promise.all([
      pathExists(path.join(itemPath, "app")),
      pathExists(path.join(itemPath, folder)),
    ]);

    const item: InstalledItem = {
      id: name,
      itemPath,
      facets: { app, service: false, plugin: false, spec, docs: false, method: false, tools: false },
      origin: "local",
      marketplaceId,
      broken: false,
    };
    const [label, originLabel, binding] = await Promise.all([
      // From the manifest of the checkout the item was found in — for a
      // branch-only app, base's manifest has never heard of it, and reading it
      // there would silently title-case the id instead of using the name the
      // app was created under.
      getItemDisplayName(item, marketplaceRoot),
      getItemOriginLabel(item),
      readItemBinding(itemPath, folder),
    ]);
    stores.push({
      id: `${ITEM_STORE_PREFIX}${item.id}`,
      root: path.join(itemPath, folder),
      // The marketplace repo, NOT the item's `spec/` folder — that folder has
      // no `.git` of its own, so anything that addresses git by repo (history,
      // `git show <ref>:<path>`) must start here. Base's checkout or the
      // branch's mount: whichever really holds the item.
      repoRoot: marketplaceRoot,
      // `items/<id>/<spec folder>` within that repo. An item store is the ORIGINAL
      // subdirectory store; its offset was always implicit in
      // branchItemStoreRoot, and stating it keeps one rule for every store.
      repoOffset: path.join("items", item.id, folder),
      label,
      owner: "item",
      writable: true, // always the user's own — a registered marketplace's item never reaches here
      requiresPromote: false,
      originLabel,
      marketplaceId,
      ...binding,
    });
  }
  return stores;
}
