import { execFile } from "child_process";
import { promisify } from "util";

// The git work on a user's source checkout that needs no container: is it a
// repository, is it shallow, and integrating a fetched tip without losing
// the user's commits. Apart from provision.ts (which also drives Docker) so
// it can be driven against real repositories in a test
// (tests/bastion/source-git.test.ts).
//
// Every function takes the git it runs as a GitRunner rather than running git
// itself, because WHERE git runs is the security boundary: a user's checkout
// carries its own .git/config (core.fsmonitor, hooks, filters, credential
// helpers…), which git obeys — so git on a user's checkout runs only in that
// user's sandbox (./user-sandbox), never in the Bastion, which is root on the
// host. `trustedGit` is for the repositories the Bastion itself owns.

const execFileAsync = promisify(execFile);

export interface GitOutput {
  stdout: string;
  stderr: string;
}

export interface GitRunOptions {
  /** Added to git's environment. */
  env?: Record<string, string>;
  /** Kill git after this long (default: the runner's own). */
  timeoutMs?: number;
}

/**
 * `git <args>` in one repository. Rejects as `execFile` does: an Error whose
 * message carries git's stderr, with `code` (git's exit code, a number) and
 * `stdout`/`stderr`.
 */
export type GitRunner = (args: string[], opts?: GitRunOptions) => Promise<GitOutput>;

/**
 * git, in this process, in a repository the BASTION owns and trusts — the
 * deployment's checkout and the Bastion's mirror of it — never a user's.
 */
export function trustedGit(repo: string): GitRunner {
  return async (args, opts = {}) => {
    const { stdout, stderr } = await execFileAsync("git", ["-C", repo, ...args], {
      ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
      ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}),
      maxBuffer: 64 * 1024 * 1024,
    });
    return { stdout: String(stdout), stderr: String(stderr) };
  };
}

/** git's exit code for a failed command, or undefined when it never ran. */
function exitCode(err: unknown): number | undefined {
  const code = (err as { code?: unknown }).code;
  return typeof code === "number" ? code : undefined;
}

/** True if git, run in a checkout whose `.git` exists, says it is a healthy
 *  repository (rev-parse succeeds). */
export async function isValidGitRepo(git: GitRunner): Promise<boolean> {
  try {
    await git(["rev-parse", "--git-dir"]);
    return true;
  } catch (err) {
    // Only git's own "not a git repository" means it: the caller WIPES a
    // checkout this answers false for, so any other failure must stop it.
    if (/not a git repository/i.test(String((err as { stderr?: unknown }).stderr ?? (err as Error).message))) return false;
    throw err;
  }
}

/** True when a repo is a shallow clone (it has no complete history). */
export async function isShallowRepo(git: GitRunner): Promise<boolean> {
  // No fallback: read as "not shallow", a failure sent a full fetch at a
  // shallow source, which dies with a far less useful error.
  const { stdout } = await git(["rev-parse", "--is-shallow-repository"]);
  return stdout.trim() === "true";
}

/**
 * Integrate FETCH_HEAD **without discarding local commits**.
 *
 * Order matters: refuse on a dirty tree BEFORE touching anything, prefer a
 * fast-forward, and if a real merge is needed and it conflicts, `merge --abort`
 * so the checkout is left exactly as it was. The whole point of this mode is
 * that the user's own work survives, so every failure path must be a no-op
 * rather than a partial state.
 */
export async function integrateByPull(
  git: GitRunner,
  targetBranch: string,
  currentBranch: string,
  log: (msg: string) => void,
): Promise<void> {
  const { stdout: dirty } = await git(["status", "--porcelain"]);
  // package-lock.json churn from a previous npm install is expected and is not
  // the user's work — the same allowance the Supervisor's promote makes.
  const meaningful = dirty
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !l.endsWith("package-lock.json"));
  if (meaningful.length > 0) {
    log(`Refusing to pull — uncommitted changes in src/:\n${meaningful.join("\n")}`);
    throw new Error(
      `Cannot pull: ${meaningful.length} uncommitted change(s) in src/. ` +
      `Commit or back up your changes before updating.\n${meaningful.join("\n")}`,
    );
  }
  if (dirty.trim()) {
    log("Discarding package-lock.json churn from a previous install …");
    await git(["checkout", "--", "package-lock.json"]);
  }

  if (currentBranch !== targetBranch) {
    // Check out the existing local branch if there is one (never -B, which would
    // move it and lose commits); otherwise create it from the fetched tip.
    // show-ref exits 1 for exactly "no such ref"; anything else is a failure.
    const exists = await git(["show-ref", "--verify", "--quiet", `refs/heads/${targetBranch}`]).then(
      () => true,
      (err: unknown) => {
        if (exitCode(err) === 1) return false;
        throw err;
      },
    );
    log(exists ? `Switching to existing ${targetBranch} …` : `Creating ${targetBranch} from the fetched tip …`);
    await git(exists ? ["checkout", targetBranch] : ["checkout", "-b", targetBranch, "FETCH_HEAD"]);
  }

  // Ask whether a fast-forward is POSSIBLE (exit 0 yes, 1 no), then do it and
  // let it fail with its own cause. Reading any failure of `merge --ff-only` as
  // "diverged" sent a held lock or a permission error into a real merge, and
  // the user was told about a conflict that did not exist.
  const canFastForward = await git(["merge-base", "--is-ancestor", "HEAD", "FETCH_HEAD"]).then(
    () => true,
    (err: unknown) => {
      if (exitCode(err) === 1) return false;
      throw err;
    },
  );
  if (canFastForward) {
    try {
      await git(["merge", "--ff-only", "FETCH_HEAD"]);
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      log(`Fast-forward failed:\n${raw}`);
      throw new Error(`Cannot pull: the fast-forward to ${targetBranch} failed — nothing was merged.\n${raw}`);
    }
    log("Fast-forwarded to the fetched tip");
    return;
  }

  log("Local commits diverge from the remote — merging …");
  try {
    await git(["-c", "user.email=bos@localhost", "-c", "user.name=BrowserOS", "merge", "--no-edit", "FETCH_HEAD"]);
    log("Merge succeeded — local commits preserved");
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    let conflicts = "";
    try {
      conflicts = (await git(["diff", "--name-only", "--diff-filter=U"])).stdout;
    } catch (listErr) {
      log(`Could not list the conflicting files: ${(listErr as Error).message}`);
    }
    // "Left untouched" is only true once the abort succeeded — say otherwise.
    try {
      await git(["merge", "--abort"]);
    } catch (abortErr) {
      const why = (abortErr as Error).message;
      log(`Merge failed AND could not be aborted — the checkout is mid-merge:\n${raw}\n${why}`);
      throw new Error(
        `Cannot pull: merging ${targetBranch} failed, and \`git merge --abort\` failed too — src/ is left mid-merge.\n` +
        `Merge: ${raw}\nAbort: ${why}`,
      );
    }
    log(`Merge failed and was aborted — checkout unchanged:\n${raw}`);
    throw new Error(
      `Cannot pull: merging ${targetBranch} would conflict` +
      (conflicts.trim() ? ` in:\n${conflicts.trim()}` : "") +
      `\nThe merge was aborted. Resolve the conflict in BrowserOS before updating.`,
    );
  }
}

