import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { itemLinkPath, itemConfigDir, isItemInstalled, itemProvenanceKey, RESERVED_ITEM_IDS } from "@/system/items/installed";
import { dataDir } from "@/os/data-dir";
import { orAbsent, pathExists } from "@/os/path-exists";
import { RUNTIME_STATE_FILE } from "@/core/service/types";
import { seedItemBundledAssets, removeItemSkillLinks, removeItemAgentCopies, type SeedBundledAssetsResult } from "./bundledAssets";

/**
 * Installing = ONE symlink, plus seeding config (035-install-by-symlink).
 *
 *   dataDir()/system/<item-id>        -> the item directory (marketplace clone or user-marketplaces/<m>/items)
 *   dataDir()/system/config/<item-id> -> a REAL directory, copied from the item's config/ defaults
 *
 * Nothing else is created and no item content is copied. This replaces the
 * previous six-symlinks-per-item scheme (`system/services`, `system/app`,
 * `system/hooks`, `config/<id>`, `specs/external-specs/<id>`,
 * `docs/external-docs/<id>`) — two of which had no readers at all.
 *
 * Config is the single permitted copy, and only because it is mutable STATE
 * rather than content: a service writes `runtime.json` into its config directory
 * when it binds a port, and that must never land inside a read-only marketplace
 * clone that BOS later `git pull`s.
 */

function wrapFsError(err: unknown, action: string, target: string): Error {
  const e = err as NodeJS.ErrnoException;
  if (e.code === "EACCES" || e.code === "EPERM") {
    return new Error(`Permission denied ${action} "${target}". Check filesystem permissions for dataDir() and retry.`);
  }
  return new Error(`Failed ${action} "${target}": ${e.message}`);
}

/**
 * Seed `system/config/<id>/` from the item's `config/` defaults.
 *
 * Never overwrites: on reinstall the user's existing settings win over the
 * item's defaults, and uninstall deliberately leaves this directory behind so a
 * reinstall keeps them.
 *
 * Never seeds `runtime.json`, even when an item ships one: it is the service
 * manager's record of a port bound RIGHT NOW, and the Supervisor routes the
 * service's socket by it. Terminal shipped `{ port: 3001 }`, and every open of
 * its app was forwarded to a port nothing listened on.
 */
export async function seedItemConfig(itemPath: string, itemId: string, root?: string): Promise<void> {
  const dest = itemConfigDir(itemId, root);
  if (await pathExists(dest)) return;

  const src = path.join(itemPath, "config");
  try {
    await fs.mkdir(dest, { recursive: true });
    const runtimeState = path.join(src, RUNTIME_STATE_FILE);
    if (await pathExists(src)) await fs.cp(src, dest, { recursive: true, filter: (file) => file !== runtimeState });
  } catch (err) {
    throw wrapFsError(err, "seeding config into", dest);
  }
}

/**
 * Install an item: create `system/<id>` → itemPath, seed its config, then copy
 * any bundled agents/skills into data/ (040-okf-knowledge-base).
 *
 * `root` targets a FEATURE BRANCH's data clone instead of this process's live
 * root, so an install done from base lands where that branch's preview will
 * read it (lib/devharness/branch-data-root.ts). Omitted = the live root.
 *
 * Idempotent — a re-install replaces the link and leaves existing config alone.
 *
 * Returns the bundled-asset outcome so the caller can surface a keep-vs-replace
 * prompt for anything that diverged locally. Nothing diverged is the common
 * case, and it returns empty arrays; callers that don't care can ignore it.
 */
export async function installItemLink(itemPath: string, itemId: string, root?: string): Promise<SeedBundledAssetsResult> {
  if (RESERVED_ITEM_IDS.has(itemId)) {
    throw new Error(`"${itemId}" is a reserved item id — dataDir()/system/${itemId}/ is used by BOS itself.`);
  }
  if (!(await pathExists(itemPath))) {
    throw new Error(`Cannot install "${itemId}": item directory does not exist: ${itemPath}`);
  }
  // An item id that another source's METHOD holds: the two would share
  // system/config/<id>/ (security) — refused, naming both.
  const { assertItemIdIsNoOtherMethod } = await import("@/lib/specs/method/install");
  await assertItemIdIsNoOtherMethod(itemId);

  // Two marketplaces can offer the same item id, but the flat system/ namespace
  // holds only one. Refuse rather than silently rebinding an existing install.
  const link = itemLinkPath(itemId, root);
  let existing: string | undefined;
  try {
    existing = await orAbsent(fs.readlink(link));
  } catch (err) {
    // EINVAL: something that is not a link sits where the item link goes — a
    // real directory nobody should replace by installing over it.
    if ((err as NodeJS.ErrnoException).code === "EINVAL") throw new Error(`${link} exists and is not an item link; refusing to replace it.`);
    throw err;
  }
  if (existing) {
    const resolved = path.resolve(path.dirname(link), existing);
    // By provenance, not absolute path — see itemProvenanceKey. `root` is the
    // branch clone for a branch install; its inherited link points into base,
    // which is the same item's pre-branch copy, not a different source.
    const roots = [root ?? dataDir(), dataDir()];
    if (itemProvenanceKey(resolved, roots) !== itemProvenanceKey(itemPath, roots)) {
      throw new Error(
        `"${itemId}" is already installed from a different source (${resolved}). ` +
        `Uninstall it first if you want to install this one instead.`,
      );
    }
  }

  try {
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.rm(link, { force: true });
    await fs.symlink(path.resolve(itemPath), link, "dir");
  } catch (err) {
    throw wrapFsError(err, "creating item symlink at", link);
  }

  await seedItemConfig(itemPath, itemId, root);
  return seedItemBundledAssets(itemPath, itemId, undefined, root);
}

/**
 * Uninstall: remove the item symlink AND the data/skills/ symlinks that route
 * through it. Seeded config is intentionally kept, so reinstalling preserves
 * the user's settings; COPIED skills (a locally-edited fork) are kept too —
 * they are the user's work, not the item's.
 *
 * The skill sweep runs FIRST: it identifies this item's links by their
 * `../system/<id>` text, and while the sweep works on dangling links too,
 * removing the item link first would leave a window where a crash strands
 * them. This order fails safe — a crash after the sweep leaves an installed
 * item that simply re-seeds its links on the next reconcile pass.
 */
/** Uninstall the item's link and what it brought: its skill links, and the
 *  agent copies the user never edited — the edited ones are kept and returned
 *  (057 FR-018). */
export async function uninstallItemLink(itemId: string): Promise<{ keptAgents: { id: string; name: string }[] }> {
  await removeItemSkillLinks(itemId);
  const keptAgents = await removeItemAgentCopies(itemId);
  try {
    await fs.rm(itemLinkPath(itemId), { force: true });
  } catch (err) {
    throw wrapFsError(err, "removing item symlink at", itemLinkPath(itemId));
  }
  return { keptAgents };
}

/** True when `dataDir()/system/<id>` exists — the definition of "installed". */
export async function isInstalled(itemId: string): Promise<boolean> {
  return isItemInstalled(itemId);
}

// ── Transitional aliases ──────────────────────────────────────────────────────
// The app surface still speaks in terms of "the app's symlink". Under 035 an
// app has no symlink of its own — its item does — so these map onto the item
// link. Kept as named aliases (rather than rewriting every call site at once)
// because the app registry's uninstall/restore semantics need a decision of
// their own: with one link per item, "uninstalled but still listed" no longer
// has a representation.

/** Install the item that carries this app. */
export async function createAppSymlink(itemPath: string, itemId: string, root?: string): Promise<void> {
  await installItemLink(itemPath, itemId, root);
}

/** Uninstall the item that carries this app. */
export async function removeAppSymlink(itemId: string): Promise<void> {
  await uninstallItemLink(itemId);
}
