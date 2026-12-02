import "server-only";
import { promises as fs } from "node:fs";
import path from "node:path";
import { execFile } from "@/lib/process";
import { pathExists } from "@/os/path-exists";
import { logger } from "@/lib/logging/server-logger";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { readPluginManifestAt, pluginUsesOf } from "@/lib/bos-plugins/manifest";
import type { PluginUse } from "@/lib/bos-plugins/types";
import type { InstalledItem } from "./installed";
import { commitAt } from "./consent-commit";
import { noItemUpdate, type ItemUpdateResult } from "./update-summary";

// THE item update. Installed items are symlinks into the repository that holds
// them (035) — a marketplace clone, or one of the user's own marketplaces
// (034, 071) — so whatever moves that repository's checkout updates every item it
// hosts, with no reinstall. The move itself differs (the Marketplace's sync
// fast-forwards to `@{upstream}`; Settings → Repositories pulls, rebases or
// adopts; the reconciliation pipeline merges), and is the caller's. What
// surrounds it is the same for all of them, and is this function:
//
//   BEFORE the move — consent (057 Q-10): code of an installed item that needs
//   consent changes only with it. Unless the user consented to the very commit
//   the target is (`consented`, consent-commit.ts), ItemCodeChangeConsentError
//   naming that commit, and the checkout stays where it was. The question names
//   what the update adds to each plugin's declarations (065 C-2), read from the
//   target by the one reader — an invalid declaration refuses the update by name.
//
//   AFTER the move — the new code runs at once: the changed items' bundled
//   agents are re-seeded (068 A-1), every plugin the repository hosts reloads
//   (057; a failure is recorded on the item, which stays installed), each
//   changed service restarts.
//
// A pull of the user's marketplace once did neither: Role Play 0.4.0 arrived on disk, its
// app called a route the 0.1.0 plugin still in memory did not have, and the
// user saw "No handler" (tests/apps/repository-pull-updates-items.test.ts).
// There is no second copy of these steps anywhere; a new way of moving such a
// repository calls this.

const COMPONENT = "items.update";

export interface ItemUpdateOptions {
  /** The ref the checkout is about to move to. The consent question is asked
   *  about what moving HEAD there would change, and names the commit it is. */
  target: string;
  /** The commit the user consented to (the request repeated after the consent
   *  dialog, naming the commit its question described). It answers the
   *  question only when `target` is that commit (consent-commit.ts). */
  consented?: string;
  /** Names the repository in the consent question — the marketplace id for a
   *  marketplace — a clone or one of the user's own — otherwise the repository's label. */
  source: string;
}

async function gitOut(repo: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd: repo, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
  return String(stdout);
}

const headOf = async (repo: string) => (await gitOut(repo, ["rev-parse", "HEAD"])).trim();

const changedBetween = async (repo: string, from: string, to: string) =>
  (await gitOut(repo, ["diff", "--name-only", from, to])).split("\n").filter(Boolean);

interface HostedItem extends InstalledItem {
  /** The item's directory relative to the repository, `/`-separated — the
   *  prefix of its paths in `git diff`. */
  rel: string;
}

/** The installed items whose directory lives in `repo`'s own work tree — not
 *  merely under it: BOS's checkout contains `data/` in development, and the
 *  repositories in there are their own. */
async function itemsHostedBy(repo: string): Promise<HostedItem[]> {
  const { listInstalledItems } = await import("./installed");
  const root = await fs.realpath(repo);
  const hosted: HostedItem[] = [];
  for (const item of await listInstalledItems()) {
    if (item.broken) continue;
    const real = await fs.realpath(item.itemPath);
    const rel = path.relative(root, real);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    if (await nestedRepoBetween(root, real)) continue;
    hosted.push({ ...item, rel: rel.split(path.sep).join("/") });
  }
  return hosted;
}

async function nestedRepoBetween(root: string, itemPath: string): Promise<boolean> {
  for (let dir = itemPath; dir !== root && dir.startsWith(root + path.sep); dir = path.dirname(dir)) {
    if (await pathExists(path.join(dir, ".git"))) return true;
  }
  return false;
}

const touches = (changed: readonly string[], item: HostedItem) => changed.some((f) => f.startsWith(`${item.rel}/`));

/** Move `repo` with `move`, inside the item update. A repository that hosts no
 *  installed item is moved and nothing else happens; one whose HEAD did not
 *  move (already up to date, a refused rebase) changes no item. */
export async function updateHostedItems<T>(
  repo: string,
  opts: ItemUpdateOptions,
  move: () => Promise<T>,
): Promise<{ moved: T; items: ItemUpdateResult }> {
  const hosted = await itemsHostedBy(repo);
  if (!hosted.length) return { moved: await move(), items: noItemUpdate() };

  const before = await headOf(repo);
  await askConsent(repo, hosted, opts);

  let moved: T;
  try {
    moved = await move();
  } catch (err) {
    // The move failed — but it may have moved the checkout first (a pipeline
    // that fast-forwards, then fails its merge). Code on disk is code that
    // must run; the move's own failure is what the caller gets.
    if ((await headOf(repo)) !== before) {
      await applyUpdate(repo, hosted, before).catch((applyErr: unknown) =>
        logger().error(COMPONENT, `the items in ${repo} moved, and could not be updated after a failed move`, applyErr),
      );
    }
    throw err;
  }
  if ((await headOf(repo)) === before) return { moved, items: noItemUpdate() };
  return { moved, items: await applyUpdate(repo, hosted, before) };
}

/** A move ANOTHER process already made — the Supervisor's promote merging a
 *  branch into a canonical marketplace after base started. Only the after-move
 *  half runs: there is no move left to refuse, and the plugin loader's own
 *  per-item gate still refuses the code of a marketplace item the user never
 *  consented to. `from` is where the checkout was. */
export async function updateItemsMovedFrom(repo: string, from: string): Promise<ItemUpdateResult> {
  const hosted = await itemsHostedBy(repo);
  if (!hosted.length || (await headOf(repo)) === (await gitOut(repo, ["rev-parse", "--verify", `${from}^{commit}`])).trim()) {
    return noItemUpdate();
  }
  return applyUpdate(repo, hosted, from);
}

async function askConsent(repo: string, hosted: HostedItem[], opts: ItemUpdateOptions): Promise<void> {
  // Resolved once: the question, the uses it names and the commit it is about
  // are all read from one commit, whatever the ref names by the time it is asked.
  const commit = await commitAt(repo, opts.target);
  const changed = await changedBetween(repo, "HEAD", commit);
  const consent = await import("./origin-opt-in");
  const needConsent = hosted.filter((i) => consent.requiresOriginOptIn(i.facets, i.origin) && touches(changed, i));
  if (!needConsent.length) return;
  // Computed trusted or not, so an invalid declaration refuses the update by
  // name BEFORE anything moves.
  const addsUses = await Promise.all(needConsent.map((i) => usesAddedBy(repo, commit, i, changed)));
  if (opts.consented === commit) return;
  const { getItemDisplayName } = await import("@/lib/marketplace/item-manifest");
  const items = await Promise.all(
    needConsent.map(async (i, n) => ({ itemId: i.id, itemName: await getItemDisplayName(i), addsUses: addsUses[n] })),
  );
  throw new consent.ItemCodeChangeConsentError(opts.source, items, commit);
}

/** The declarations `target`'s `plugin/bos-plugin.json` adds to what the item
 *  declares now (065). Read from git, never from a catch: `git ls-tree` says
 *  whether the file exists there (a deleted manifest adds nothing), `git show`
 *  gives it, and the one reader judges it — an invalid declaration throws,
 *  naming the file. */
async function usesAddedBy(repo: string, target: string, item: HostedItem, changed: readonly string[]): Promise<PluginUse[]> {
  const file = `${item.rel}/plugin/bos-plugin.json`;
  if (!changed.includes(file)) return [];
  if (!(await gitOut(repo, ["ls-tree", "--name-only", target, "--", file])).trim()) return [];
  const where = `${file} (${target})`;
  const raw = parseJsonOrUndefined(await gitOut(repo, ["show", `${target}:${file}`]));
  if (raw === undefined) throw new Error(`${where} is not valid JSON — the update is refused`);
  const incoming = pluginUsesOf(raw, where);
  const current = item.facets.plugin ? (await readPluginManifestAt(path.join(item.itemPath, "plugin"), item.id)).uses : [];
  return incoming.filter((u) => !current.includes(u));
}

/** The new code runs now. `before` are the items as they were: an item that
 *  had a plugin is reloaded even when the update removed it (or the item), so
 *  the old code does not keep running — the reload then fails, by name. */
async function applyUpdate(repo: string, before: HostedItem[], from: string): Promise<ItemUpdateResult> {
  const result = noItemUpdate();
  const changed = await changedBetween(repo, from, "HEAD");
  const after = await itemsHostedBy(repo);
  const hadPlugin = new Set(before.filter((i) => i.facets.plugin).map((i) => i.id));

  // The update reaches the items' bundled agents now, by the install's own
  // provenance contract (068 A-1): an untouched copy is replaced — the user's
  // permission overlay kept — an edited one is a conflict, queued.
  const { seedItemBundledAssets } = await import("@/system/marketplace/install/bundledAssets");
  for (const item of after.filter((i) => touches(changed, i))) {
    const seeded = await seedItemBundledAssets(item.itemPath, item.id);
    if (seeded.conflicts.length || seeded.failures.length) {
      result.assets.push({ itemId: item.id, conflicts: seeded.conflicts, failures: seeded.failures });
    }
  }

  // Every plugin the repository hosts reloads (a failure is recorded on the
  // item, which stays installed); each changed service restarts.
  const { reloadItemPlugin } = await import("@/lib/bos-plugins/loader");
  const plugins = new Set([...after.filter((i) => i.facets.plugin).map((i) => i.id), ...hadPlugin]);
  for (const itemId of plugins) {
    try {
      await reloadItemPlugin(itemId);
      result.reloaded.push(itemId);
    } catch (err) {
      result.reloadFailures.push({ itemId, error: (err as Error).message });
    }
  }
  const changedServices = after.filter((i) => i.facets.service && touches(changed, i));
  if (changedServices.length) {
    const { serviceManager } = await import("@/core/service/ServiceManager");
    for (const item of changedServices) await serviceManager().restart(item.id);
  }
  if (result.reloaded.length || result.reloadFailures.length || changedServices.length) {
    logger().info(COMPONENT, "updated", {
      repo,
      reloaded: result.reloaded,
      reloadFailures: result.reloadFailures.map((f) => f.itemId),
      restarted: changedServices.map((i) => i.id),
    });
  }
  return result;
}
