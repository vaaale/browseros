import "server-only";
import path from "path";
import { listStores } from "@/lib/specs/stores";
import { dataDir } from "@/os/data-dir";
import { hasGitDir, resolveMainWorktreeRoot } from "./git-ops";
import { ensureRepo } from "@/lib/gitfs/store";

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

/** Discover the GitFS instances currently configured in BOS. Ordered spec
 *  stores → installed apps → BrowserOS source. Never throws. */
export async function getAvailableGitFsInstances(): Promise<GitFsInstance[]> {
  const instances: GitFsInstance[] = [];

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
  // shared user-apps repo (item-stores.ts), whose `repoRoot` genuinely does
  // have a `.git` — ensureRepo below guarantees it. Admitted here, each
  // installed item would offer a remote add/push/pull that acts on the WHOLE
  // user-apps repo (already listed once, under its own id) while the UI
  // presents it as scoped to that one item's spec.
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
  } catch {
    // No spec stores discovered — fine.
  }

  // User apps GitFS (002-service-daemons) — the user's own local marketplace
  // AND the install target for every item, apps included (there is no separate
  // apps repo). Same concept as a spec store: BOS never populates or deletes
  // from it, only ensures it's a git repo (a no-op if the user already cloned
  // their own remote there).
  try {
    const userApps = path.join(dataDir(), "user-apps");
    await ensureRepo(userApps);
    if (await hasGitDir(userApps)) {
      instances.push({ id: "user-apps", label: "User Apps", vfsPath: "/user-apps", root: userApps });
    }
  } catch {
    // user-apps dir absent or not a repo — fine.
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

  return instances;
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
  return (await getAvailableGitFsInstances()).find((i) => i.id === id);
}
