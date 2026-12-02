import "server-only";
import { listStores } from "@/lib/specs/stores";
import { hasGitDir, resolveMainWorktreeRoot } from "./git-ops";
import { listWritableMarketplaces, WRITABLE_DIR } from "@/lib/marketplace/writable";
import { gitLogger } from "./logging";

// Central registry of the GitFS instances configured in BOS. Any git-backed
// content root that supports external remotes is discovered here, so the
// Settings → Versions UI (and anything else) can list them WITHOUT a hand-kept
// registry file: if a new GitFS is added elsewhere (a new spec store, a future
// content root), it shows up automatically.
//
// Discovery mirrors the "list the container, no central registry" rule used by
// spec-store discovery (018) and installed-app discovery: we enumerate the known
// content roots and keep the ones that are actually their own git repository.

/** The id used for the BrowserOS source repo instance. Legacy remotes with no
 *  explicit `filesystem` tag belong to this instance. */
export const SOURCE_FS_ID = "bos-src";

export interface GitFsInstance {
  /** Stable id used as the `filesystem` tag on remote configs and as a query param. */
  id: string;
  /** Human label shown as the card title. */
  label: string;
  /** VFS-facing mount path shown as the card description (e.g. "/user-specs"). */
  vfsPath: string;
  /** Absolute path to the git repository backing this filesystem. */
  root: string;
}

/** What discovery found — and, separately, which content roots it could NOT
 *  look at and why. The two used to be one list: a root that failed to open was
 *  dropped as "fine", which made a broken repository indistinguishable from one
 *  that does not exist. */
interface Discovery {
  instances: GitFsInstance[];
  failures: Array<{ source: string; message: string }>;
}

/** Discover the GitFS instances currently configured in BOS. Ordered spec
 *  stores → installed apps → BrowserOS source. A content root that cannot be
 *  opened is LOGGED with its cause and left out, so one broken repository does
 *  not take down every listing (the Repositories page, the branch dropdown). A
 *  caller asking for ONE instance by id gets the failure instead — see
 *  getGitFsInstance. */
export async function getAvailableGitFsInstances(): Promise<GitFsInstance[]> {
  const { instances, failures } = await discoverGitFsInstances();
  for (const f of failures) {
    gitLogger().error({ op: "gitfs.discover", success: false, error: { code: "GITFS_DISCOVERY_FAILED", message: `${f.source}: ${f.message}` } });
  }
  return instances;
}

async function discoverGitFsInstances(): Promise<Discovery> {
  const instances: GitFsInstance[] = [];
  const failures: Discovery["failures"] = [];

  // Spec stores. The git repo backing a store is `repoRoot`, NOT `root`: a
  // registered project repository keeps its specs in a SUBDIRECTORY of its repo
  // (`<repo>/openspec`, where that framework's own CLI expects them), so its
  // `.git` sits one level above the store root (050, nearestRepoRoot). Guarding
  // on `root` found no `.git` there and skipped every such store silently — it
  // never reached this list, so Settings -> Repositories matched no instance to
  // the row and rendered no Push/Pull at all. For a store that IS its own repo
  // `repoRoot === root`, so nothing else changes.
  //
  // An item-owned store (owner: "item") must still be excluded, and now only
  // this explicit check does it: it is rooted at a bare subdirectory of the
  // marketplace repo it lives in (item-stores.ts), whose `repoRoot` genuinely
  // does have a `.git`. Admitted here, each installed item would offer a remote
  // add/push/pull that acts on the WHOLE marketplace repo (already listed once,
  // under its own id) while the UI presents it as scoped to that one item's spec.
  try {
    for (const store of await listStores()) {
      if (store.owner === "item") continue;
      if (!(await hasGitDir(store.repoRoot))) continue;
      instances.push({
        id: store.id,
        label: store.label,
        vfsPath: `/${store.id}`,
        root: store.repoRoot,
      });
    }
  } catch (e) {
    // NOT "no spec stores": listStores answers an absent specs root with [] on
    // its own. Reaching here means the stores could not be read.
    failures.push({ source: "spec stores", message: (e as Error).message });
  }

  // The user's own marketplaces (071) — every one a repository of its own, its
  // folder name its id (which is also what remote configs are tagged with).
  // Found by scanning, never created here: BOS creates a marketplace only when
  // the user adds one (Settings → Repositories, setup).
  try {
    for (const mk of await listWritableMarketplaces()) {
      if (!mk.isRepo) continue;
      instances.push({ id: mk.id, label: mk.label, vfsPath: `/${WRITABLE_DIR}/${mk.id}`, root: mk.root });
    }
  } catch (e) {
    failures.push({ source: "the user's marketplaces", message: (e as Error).message });
  }

  // BrowserOS source repo. NOT simply process.cwd() — under the Supervisor,
  // the process serving this very request may be running from a detached,
  // linked worktree (bos-worktrees/base), where branch/remote git operations
  // (Settings -> Versions -> Pull/Push) would silently no-op against a
  // throwaway detached HEAD instead of the real `refs/heads/<branch>`. See
  // resolveMainWorktreeRoot's doc comment for the full explanation.
  const src = await getSourceRepoRoot();
  if (await hasGitDir(src)) {
    instances.push({ id: SOURCE_FS_ID, label: "BrowserOS Source", vfsPath: "/", root: src });
  }

  return { instances, failures };
}

let cachedSourceRepoRoot: string | undefined;

/** The BrowserOS source repo's MAIN working tree root — resolved once per
 *  process and cached, since it never changes for the lifetime of a running
 *  server. Exported so callers that need the source repo path without going
 *  through a specific filesystem id (e.g. the git-remotes API route's
 *  no-filesystem-specified legacy path) resolve it the same way. */
export async function getSourceRepoRoot(): Promise<string> {
  if (cachedSourceRepoRoot) return cachedSourceRepoRoot;
  cachedSourceRepoRoot = await resolveMainWorktreeRoot(process.cwd());
  return cachedSourceRepoRoot;
}

/** Look up a single GitFS instance by id. */
export async function getGitFsInstance(id: string): Promise<GitFsInstance | undefined> {
  const { instances, failures } = await discoverGitFsInstances();
  const hit = instances.find((i) => i.id === id);
  if (hit) return hit;
  // Not found is only an answer when discovery saw everything. Otherwise the
  // instance may be exactly the root that failed to open.
  if (failures.length) {
    throw new Error(`could not look up repository '${id}' — ${failures.map((f) => `${f.source}: ${f.message}`).join("; ")}`);
  }
  return undefined;
}
