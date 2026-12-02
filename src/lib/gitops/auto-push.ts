import "server-only";
import { readRemoteConfigs, belongsToFilesystem, type GitRemoteConfig } from "./remote-config";
import { gitLock } from "./lock";
import { resolveAuth } from "./auth";
import { pushRepo, type GitError } from "./git-ops";
import { gitLogger } from "./logging";

export interface AutoPushResult {
  remoteName: string;
  status: "success" | "failed";
  error?: { code: string; message: string };
}

/** The remotes of ONE repository (by its GitFS id) that push unattended —
 *  the Supervisor's rule for a promote (tools/supervisor/lib/push.mjs
 *  runAutoPush), so a push BOS makes itself (071's moveItem) agrees with it.
 *
 *  It took a `repoPath` it never used and returned every auto-push remote of
 *  EVERY repository, minus any named "origin" — which nothing called, and which
 *  would have pushed one repository's commits to another's remotes. */
export function getAutoPushRemotes(filesystem: string): GitRemoteConfig[] {
  return readRemoteConfigs().filter((r) => r.autoPush && belongsToFilesystem(r.filesystem, filesystem));
}

export async function executeAutoPush(
  repoPath: string,
  filesystem: string,
  branch: string,
): Promise<AutoPushResult[]> {
  const op = "auto-push.execute";
  const remotes = getAutoPushRemotes(filesystem);
  if (!remotes.length) {
    gitLogger().debug({ op, repoPath });
    return [];
  }

  gitLogger().info({ op, repoPath, remote: remotes.map((r) => r.name).join(",") });
  const results: AutoPushResult[] = [];

  for (const remote of remotes) {
    const release = await gitLock().acquire(repoPath, `auto-push:${remote.name}`);
    try {
      const authType = remote.provider === "github" || remote.provider === "gitlab" ? "oauth" : "token";
      const auth = await resolveAuth(remote.name, authType, remote.provider);
      await pushRepo(repoPath, remote.name, branch, auth ?? undefined);
      results.push({ remoteName: remote.name, status: "success" });
      gitLogger().info({ op, repoPath, remote: remote.name, success: true });
    } catch (err) {
      const gitErr = err as GitError;
      results.push({
        remoteName: remote.name,
        status: "failed",
        error: { code: gitErr.code, message: gitErr.message },
      });
      gitLogger().warn({ op, repoPath, remote: remote.name, success: false, error: { code: gitErr.code, message: gitErr.message } });
    } finally {
      await release();
    }
  }

  return results;
}
