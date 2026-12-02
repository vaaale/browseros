import "server-only";
import { execFile as exec } from "@/lib/process";
import { pathExists } from "@/os/path-exists";
import { promises as fs } from "node:fs";
import path from "node:path";
import { logger } from "@/lib/logging/server-logger";
import { getGitIdentity } from "@/lib/config/store";

// Git worktree + commit helpers for SpecFS (027-vfs-specfs). This is a FRAGILE
// path: worktree provisioning, pruning, and merges are orchestration over the
// git CLI, not pure logic, and they interact with the Supervisor's own worktree
// model (020). Every operation logs at DEBUG so a broken preview/promote cycle
// is diagnosable, and every operation surfaces failures with context rather than
// swallowing them (the one deliberate exception is documented inline).
//
// Reuses the local-identity + init discipline of src/lib/gitfs/store.ts.

const COMPONENT = "specfs.git";

// A local identity so commits never fail on a machine with no global git
// config. Sourced from Settings → Versions (defaults to "BrowserOS" <bos@localhost>).
async function identityArgs(): Promise<string[]> {
  const { name, email } = await getGitIdentity();
  return ["-c", `user.name=${name}`, "-c", `user.email=${email}`];
}

/** Run a git command in `cwd`, returning trimmed stdout. Throws with context. */
export async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await exec("git", [...(await identityArgs()), ...args], {
      cwd,
      timeout: 20_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return stdout.trim();
  } catch (err) {
    logger().debug(COMPONENT, "git command failed", { cwd, args, err: String(err) });
    // With context — and with what a caller needs to tell git's own "no" from
    // a failure (exit code, stderr), which the bare re-wrap used to drop.
    const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown };
    throw Object.assign(new Error(`git ${args[0]} failed in ${cwd}: ${(err as Error).message}`, { cause: err }), {
      code: e.code,
      stdout: e.stdout,
      stderr: e.stderr,
    });
  }
}

/** Local branches present in the repo (short names). */
export async function localBranches(repoRoot: string): Promise<string[]> {
  const out = await git(repoRoot, ["branch", "--format=%(refname:short)"]);
  return out.split("\n").map((s) => s.trim()).filter(Boolean);
}

/** The repo's default (currently checked-out) branch, or "main" as a fallback. */
export async function defaultBranch(repoRoot: string): Promise<string> {
  try {
    return await git(repoRoot, ["symbolic-ref", "--short", "HEAD"]);
  } catch (err) {
    // git's own "no current branch": a detached HEAD, or no repository here.
    if (/is not a symbolic ref|not a git repository/.test(String((err as { stderr?: unknown }).stderr ?? ""))) return "main";
    throw err;
  }
}

/** Whether a working tree (repo root OR a worktree dir) has uncommitted changes.
 *
 *  `scoped` restricts the question to `dir`'s own subtree — for a store whose
 *  content root is a SUBDIRECTORY of its repo (a registered repository keeping
 *  its specs in `<repo>/openspec`), the rest of that repo is the user's source
 *  code and its dirtiness is none of SpecFS's business. `git status` ignores the
 *  cwd unless given a pathspec, so this has to be asked for explicitly. */
export async function hasUncommitted(dir: string, scoped = false): Promise<boolean> {
  // A status that fails is an error — read as "", it said "nothing uncommitted".
  const out = await git(dir, ["status", "--porcelain", ...(scoped ? ["."] : [])]);
  return out.length > 0;
}

/**
 * Ensure a worktree of `repoRoot` exists at `worktreePath`, checked out on
 * `branch` (created from the default branch if absent). Idempotent: reuses an
 * existing worktree. Returns `worktreePath`.
 *
 * FRAGILE: `git worktree add` refuses a branch already checked out elsewhere
 * (e.g. held by the Supervisor). Callers that might collide must resolve
 * precedence first (see SpecFS N1 hand-off).
 */
export async function ensureWorktree(
  repoRoot: string,
  worktreePath: string,
  branch: string,
): Promise<string> {
  const existing = await pathExists(path.join(worktreePath, ".git"));
  if (existing) {
    logger().debug(COMPONENT, "reusing existing worktree", { worktreePath, branch });
    return worktreePath;
  }
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  const branches = await localBranches(repoRoot);
  const args = branches.includes(branch)
    ? ["worktree", "add", "--quiet", worktreePath, branch]
    : ["worktree", "add", "--quiet", "-b", branch, worktreePath];
  logger().debug(COMPONENT, "provisioning worktree", {
    repoRoot,
    worktreePath,
    branch,
    created: !branches.includes(branch),
  });
  await git(repoRoot, args);
  return worktreePath;
}

/** Remove a worktree and prune stale metadata. Best-effort but logged. */
export async function pruneWorktree(repoRoot: string, worktreePath: string): Promise<void> {
  logger().debug(COMPONENT, "pruning worktree", { repoRoot, worktreePath });
  await git(repoRoot, ["worktree", "remove", "--force", worktreePath]).catch((err) => {
    logger().warn(COMPONENT, "worktree remove failed; pruning anyway", { worktreePath, err: String(err) });
  });
  // Housekeeping after the removal above: a failed prune leaves stale metadata
  // the next prune clears; logged, not fatal.
  await git(repoRoot, ["worktree", "prune"]).catch((err: Error) => logger().warn(COMPONENT, "worktree prune failed", { repoRoot, err: err.message }));
}

/** Absolute paths of all worktrees registered for `repoRoot` (excludes the main one). */
export async function listWorktrees(repoRoot: string): Promise<string[]> {
  const out = await git(repoRoot, ["worktree", "list", "--porcelain"]);
  const paths: string[] = [];
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      const p = line.slice("worktree ".length).trim();
      if (p && path.resolve(p) !== path.resolve(repoRoot)) paths.push(p);
    }
  }
  return paths;
}

// `commit()` used to live here — "stage everything in `dir` and commit". It was
// REMOVED rather than left unused: `git add -A` from a subdirectory stages the
// WHOLE repo, which is correct only for a store that IS its own repo, and a
// store rooted in a repo subdirectory (050) would have swept the user's
// unrelated source into a spec save. There is exactly one spec-save commit
// policy — `commitOnSave` in lib/specs/store-git.ts, which routes owns-repo vs
// pathspec-scoped — and both spec-fs implementations go through it. An
// unscoped helper sitting here is an invitation to reintroduce that bug.

/** Diff of uncommitted changes in a working tree (staged + unstaged). `scoped`
 *  narrows both the staging and the diff to `dir`'s subtree — see
 *  `hasUncommitted`. Used only to build a commit MESSAGE, so a failure to read
 *  it degrades to the deterministic fallback rather than blocking the commit. */
export async function workingDiff(dir: string, scoped = false): Promise<string> {
  const pathspec = scoped ? ["--", "."] : [];
  await git(dir, ["add", "-A", ...(scoped ? ["."] : [])]).catch((err) =>
    logger().debug(COMPONENT, "staging for commit message failed", { dir, err: String(err) }),
  );
  // Contained, as the doc says: the message falls back to its deterministic
  // form. The cause is logged.
  return git(dir, ["diff", "--cached", ...pathspec]).catch((err: Error) => {
    logger().warn(COMPONENT, "diff for the commit message failed; using the fallback message", { dir, err: err.message });
    return "";
  });
}
