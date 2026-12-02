import "server-only";
import { gitLogger } from "./logging";
import { getMountStatus, mountCachePath } from "./mount-manager";
import { fetchRepo, gitOrThrow, hasUncommittedChanges, isMergeConflict, notRestored, restore, runGitCommand } from "./git-ops";

export interface SyncStatus {
  remoteName: string;
  branch: string;
  localAhead: number;
  localBehind: number;
  hasUncommittedChanges: boolean;
  conflict: boolean | null;
  lastFetched: string | null;
  lastSynced: string | null;
}

function getRepoPath(remoteName: string): string {
  return mountCachePath(remoteName);
}

export async function getSyncStatus(remoteName: string): Promise<SyncStatus> {
  const op = "sync-status.getSyncStatus";
  const mount = getMountStatus(remoteName);
  if (!mount) {
    gitLogger().error({
      op,
      remote: remoteName,
      error: { code: "NOT_FOUND", message: `Remote "${remoteName}" is not mounted` },
    });
    throw new Error(`Remote "${remoteName}" is not mounted`);
  }

  // A fetch or a status that fails is the answer's failure, not "0 ahead, 0
  // behind, nothing uncommitted" — read that way, every mount looked in sync
  // (the routes report each mount's failure on its own row).
  const repoPath = getRepoPath(remoteName);
  const { ahead: localAhead, behind: localBehind } = await fetchRepo(repoPath, "origin", mount.branch);
  const lastFetched = new Date().toISOString();
  const uncommitted = await hasUncommittedChanges(repoPath);

  const status: SyncStatus = {
    remoteName,
    branch: mount.branch,
    localAhead,
    localBehind,
    hasUncommittedChanges: uncommitted,
    conflict: null,
    lastFetched,
    lastSynced: mount.lastSynced ?? null,
  };

  gitLogger().info({ op, remote: remoteName });
  return status;
}

export async function hasConflict(remoteName: string): Promise<boolean> {
  const op = "sync-status.hasConflict";
  const repoPath = getRepoPath(remoteName);
  const mount = getMountStatus(remoteName);
  if (!mount) {
    gitLogger().error({
      op,
      remote: remoteName,
      error: { code: "NOT_FOUND", message: `Remote "${remoteName}" is not mounted` },
    });
    throw new Error(`Remote "${remoteName}" is not mounted`);
  }

  // A dry-run merge, undone afterwards. Up to date leaves no merge to undo
  // (git has no MERGE_HEAD then, and `merge --abort` would fail).
  const result = await runGitCommand(["merge", "--no-commit", "--no-ff", `origin/${mount.branch}`], { cwd: repoPath });
  const conflict = result.exitCode !== 0 && isMergeConflict(result);
  if (result.exitCode !== 0 && !conflict) {
    throw new Error(`Conflict check failed: ${result.stderr || result.stdout}`);
  }
  const merging = (await runGitCommand(["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: repoPath })).exitCode === 0;
  const unrestored = merging ? notRestored(await restore([{ label: "merge --abort", run: () => gitOrThrow(["merge", "--abort"], { cwd: repoPath }) }])) : null;
  if (unrestored) throw new Error(`Conflict check left a merge in progress. ${unrestored}`);
  gitLogger().info({ op, remote: remoteName });
  return conflict;
}

/** The working context for a VFS-mounted repo, so a conflict here escalates
 *  through the SAME mechanism as every other repo (FR-003/FR-004, S6). */
export function mountWorkContext(remoteName: string): { repoPath: string; branch: string } | null {
  const mount = getMountStatus(remoteName);
  if (!mount) return null;
  return { repoPath: getRepoPath(remoteName), branch: mount.branch };
}

/**
 * Reconcile a mounted repo against its remote with the chosen strategy.
 *
 * 035 (FR-016): a CONFLICT is no longer a thrown dead-end. It is reported as
 * `{ status: "conflict" }` so the caller can route it through the shared
 * pipeline with this mount's working context — the same session + agent + pane
 * every other repo gets. A genuine failure (not a conflict) still throws.
 */
export async function resolveConflict(
  remoteName: string,
  strategy: "merge" | "rebase",
): Promise<{ status: "success" | "conflict" }> {
  const op = "sync-status.resolveConflict";
  const repoPath = getRepoPath(remoteName);
  const mount = getMountStatus(remoteName);
  if (!mount) {
    gitLogger().error({
      op,
      remote: remoteName,
      error: { code: "NOT_FOUND", message: `Remote "${remoteName}" is not mounted` },
    });
    throw new Error(`Remote "${remoteName}" is not mounted`);
  }

  const t0 = Date.now();

  if (strategy === "rebase") {
    const { exitCode, stdout, stderr } = await runGitCommand(["rebase", `origin/${mount.branch}`], { cwd: repoPath });
    if (exitCode !== 0) {
      const unrestored = notRestored(await restore([{ label: "rebase --abort", run: () => gitOrThrow(["rebase", "--abort"], { cwd: repoPath }) }]));
      if (unrestored) throw new Error(`Rebase failed: ${stderr || stdout}\n${unrestored}`);
      const durationMs = Date.now() - t0;
      if (isMergeConflict({ stdout, stderr })) {
        gitLogger().warn({ op, remote: remoteName, durationMs, error: { code: "REBASE_CONFLICT", message: stderr } });
        return { status: "conflict" };
      }
      gitLogger().error({
        op,
        remote: remoteName,
        durationMs,
        success: false,
        error: { code: "REBASE_FAILED", message: stderr },
      });
      throw new Error(`Rebase failed: ${stderr}`);
    }
  } else {
    const { exitCode, stdout, stderr } = await runGitCommand(["merge", `origin/${mount.branch}`], { cwd: repoPath });
    if (exitCode !== 0) {
      const durationMs = Date.now() - t0;
      if (isMergeConflict({ stdout, stderr })) {
        const unrestored = notRestored(await restore([{ label: "merge --abort", run: () => gitOrThrow(["merge", "--abort"], { cwd: repoPath }) }]));
        if (unrestored) throw new Error(`Merge conflicted, and ${unrestored.charAt(0).toLowerCase()}${unrestored.slice(1)}`);
        gitLogger().warn({ op, remote: remoteName, durationMs, error: { code: "MERGE_CONFLICT", message: stderr } });
        return { status: "conflict" };
      }
      gitLogger().error({
        op,
        remote: remoteName,
        durationMs,
        success: false,
        error: { code: "MERGE_FAILED", message: stderr },
      });
      throw new Error(`Merge failed: ${stderr}`);
    }
  }

  const durationMs = Date.now() - t0;
  gitLogger().info({ op, remote: remoteName, durationMs, success: true });
  return { status: "success" };
}

// Export helpers for testing.
export { getRepoPath as _getRepoPath };
