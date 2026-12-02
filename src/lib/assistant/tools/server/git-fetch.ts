import "server-only";
import type { AssistantTool } from "../../tools";
import { serverTool, schema, p } from "./util";
import { gitLock } from "@/lib/gitops/lock";
import { gitLogger } from "@/lib/gitops/logging";
import { buildRepoAuth } from "@/lib/gitops/auth";
import { fetchRepo, makeError, runGitCommand, type GitError } from "@/lib/gitops/git-ops";
import { updateRemoteConfig } from "@/lib/gitops/remote-config";

function err(code: string, message: string, suggestion?: string): string {
  return JSON.stringify({ error: { code, message, suggestion } });
}

interface RefSnapshot {
  [ref: string]: string;
}

/** The LOCAL remote-tracking refs for `remote` (`refs/remotes/<remote>/*`),
 *  keyed by branch — what a fetch changes. (The remote's own heads, read with
 *  `ls-remote`, are what a fetch does NOT change, and reading them needs
 *  credentials the snapshot did not have.) */
async function trackingRefs(repoPath: string, remote: string): Promise<RefSnapshot> {
  const prefix = remote === "*" ? "refs/remotes/" : `refs/remotes/${remote}/`;
  const { stdout, stderr, exitCode } = await runGitCommand(["for-each-ref", "--format=%(objectname) %(refname)", prefix], { cwd: repoPath });
  if (exitCode !== 0) throw makeError("GIT_REF_LIST_FAILED", stderr || stdout);
  const refs: RefSnapshot = {};
  for (const line of stdout.split("\n")) {
    const match = line.trim().match(/^(\S+)\s+(\S+)$/);
    if (!match) continue;
    const branch = match[2].slice(prefix.length);
    if (branch === "HEAD" || branch.endsWith("/HEAD")) continue; // the remote's default-branch pointer, not a branch
    refs[branch] = match[1];
  }
  return refs;
}

function diffRefs(before: RefSnapshot, after: RefSnapshot): {
  newBranches: string[];
  updatedBranches: string[];
  deletedBranches: string[];
} {
  const newBranches: string[] = [];
  const updatedBranches: string[] = [];
  const deletedBranches: string[] = [];

  for (const [branch, hash] of Object.entries(after)) {
    if (!before[branch]) {
      newBranches.push(branch);
    } else if (before[branch] !== hash) {
      updatedBranches.push(branch);
    }
  }

  for (const branch of Object.keys(before)) {
    if (!after[branch]) {
      deletedBranches.push(branch);
    }
  }

  return { newBranches, updatedBranches, deletedBranches };
}

export function gitFetchTools(): Record<string, AssistantTool> {
  return {
    git_fetch: serverTool(
      "git_fetch",
      "Fetch updates from remotes. Acquires the git lock, resolves authentication, fetches, detects branch changes (new/updated/deleted), and records the fetch timestamp in remote-config.json.",
      schema(
        {
          repoPath: p.str("Absolute path to the local git repository"),
          remote: p.str("Remote name to fetch from (defaults to 'origin'). Use '*' to fetch all remotes."),
          authType: p.str("Optional auth type override: 'token', 'oauth', or 'ssh' (otherwise resolved from secrets store)"),
          token: p.str("Optional inline credential (PAT, OAuth token, or SSH key data)"),
        },
        ["repoPath"],
      ),
      async (input, _ctx) => {
        const repoPath = String(input.repoPath ?? "").trim();
        const remote = input.remote != null ? String(input.remote).trim() : "origin";
        const authType = input.authType != null ? String(input.authType).trim() : undefined;
        const token = input.token != null ? String(input.token) : undefined;

        if (!repoPath) {
          return err("MISSING_PARAMS", "repoPath is required.");
        }

        const lock = gitLock();

        return await lock.withLock(repoPath, "git_fetch", async (release) => {
          try {
            const auth = await buildRepoAuth(repoPath, remote, authType, token) ?? undefined;

            // What the fetch changed, from the local tracking refs either side of it.
            const before = await trackingRefs(repoPath, remote);
            const aheadBehind = await fetchRepo(repoPath, remote, undefined, auth);
            const after = await trackingRefs(repoPath, remote);

            const updates = [diffRefs(before, after)];

            // Update lastFetched for the remote in remote-config.json.
            updateRemoteConfig(remote, { lastFetched: new Date().toISOString() });

            gitLogger().info({ op: "tool.git_fetch", repoPath, remote, success: true });

            return JSON.stringify({
              status: "success",
              updates,
              aheadBehind,
            });
          } catch (e) {
            const gitErr = e as GitError;
            const code = gitErr.code ?? "GIT_FETCH_FAILED";
            const message = gitErr.message ?? (e as Error).message;
            gitLogger().error({ op: "tool.git_fetch", repoPath, remote, error: { code, message } });
            return JSON.stringify({ status: "failed", updates: [], error: { code, message } });
          } finally {
            await release();
          }
        });
      },
    ),
  };
}
