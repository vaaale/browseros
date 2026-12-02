import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { REPO, FEATURE_BRANCH_PREFIX, FEATURE_BRANCH_SLUG } from "./config.mjs";
import { slog } from "./log.mjs";

const exec = promisify(execFile);

/** Transports the Supervisor's git may use: https, http and ssh remotes, and
 *  local ones (BOS's `bos-default` is a path, and worktrees and data clones
 *  are local). Never `ext::` (it runs a command), `fd::`, `git://` or another
 *  remote helper. GIT_ALLOW_PROTOCOL overrides every `protocol.*.allow` in git
 *  config — the defence behind BOS's URL allow-list
 *  (src/lib/gitops/remote-url.ts; BOS's own git runs with the same set,
 *  src/lib/gitops/remote-policy.ts). */
export const GIT_ALLOW_PROTOCOL = "https:http:ssh:file";

export async function git(args, cwd = REPO, env) {
  const { stdout } = await exec("git", args, {
    cwd,
    maxBuffer: 8 * 1024 * 1024,
    // Last, so no caller's env can widen it.
    env: { ...process.env, ...(env ?? {}), GIT_ALLOW_PROTOCOL },
  });
  return stdout.trim();
}

/** `git merge-base --is-ancestor`, which answers through its exit code: 1 is
 *  a definite "no", anything else is git failing and must not read as "no". */
export async function isAncestorOf(repoPath, ref, of) {
  try {
    await git(["merge-base", "--is-ancestor", ref, of], repoPath);
    return true;
  } catch (e) {
    if (e?.code === 1) return false;
    throw e;
  }
}

/**
 * Genuine existence probe (e.g. "does refs/heads/<branch> already exist" to
 * decide reuse-vs-create). Resolves `false` ONLY for the specific "not found"
 * condition; a real git failure (corrupt repo, not a git dir, permissions)
 * still throws — a failed read must never be silently read as "doesn't
 * exist". Replaces every prior `gitTry(["rev-parse","--verify",...], ignoreGitError)`
 * probe call site.
 */
export async function refExists(cwd, ref) {
  try {
    await git(["rev-parse", "--verify", ref], cwd);
    return true;
  } catch (e) {
    const msg = e?.message || String(e);
    if (/needed a single revision|unknown revision|bad revision/i.test(msg)) return false;
    throw e;
  }
}

/**
 * A mutation allowed to fail without aborting the whole operation — but the
 * failure is ALWAYS recorded, never just logged and dropped. `warnings` (an
 * array threaded from the caller all the way to its HTTP response) receives
 * one entry per failure, so a partial-failure result is visible to the UI
 * instead of masquerading as full success. Replaces every prior
 * `gitTry(args, ignoreGitError, cwd)` call site that performs a real mutation
 * (branch delete, worktree remove, checkout, reset, clean, merge --abort, …).
 */
export async function mutate(label, fn, warnings) {
  try {
    return await fn();
  } catch (e) {
    const msg = `${label} failed: ${e?.message || e}`;
    slog("warn", "mutate", msg);
    if (Array.isArray(warnings)) warnings.push(msg);
    return undefined;
  }
}

export const GIT_IDENTITY = ["-c", "user.name=BrowserOS", "-c", "user.email=bos@localhost"];

export function isFeatureBranch(branch, baseBranch) {
  if (typeof branch !== "string" || !branch.startsWith(FEATURE_BRANCH_PREFIX) || branch === baseBranch) return false;
  return FEATURE_BRANCH_SLUG.test(branch.slice(FEATURE_BRANCH_PREFIX.length));
}

export function requireFeatureBranch(branch, baseBranch) {
  if (!isFeatureBranch(branch, baseBranch)) {
    // A `prj/*` branch here is not a malformed name — it is the right name on
    // the wrong surface (053 R2). The guard stays strict; only the message gets
    // smarter, because "must match bos/<kebab-name>" sends a caller off to fix
    // a name that was already correct. A project is DRIVEN by BOS and not
    // HOSTED by it: there is no preview to provision, no candidate to build and
    // nothing to promote, so these routes have no meaning for one.
    if (typeof branch === "string" && branch.startsWith("prj/")) {
      throw new Error(
        `"${branch}" is a project branch and BrowserOS's preview/build/promote routes do not apply to it — ` +
          `BOS drives a registered project but does not host one. Use /__supervisor/workspace/* instead.`,
      );
    }
    throw new Error(`feature branch must match ${FEATURE_BRANCH_PREFIX}<kebab-name> with 1-4 lowercase dash-separated segments`);
  }
  return branch;
}

export function tagStamp() {
  const d = new Date();
  const z = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}-${z(d.getHours())}_${z(d.getMinutes())}_${z(d.getSeconds())}`;
}

// npm install (run on every container start by docker-entrypoint.sh, and again
// after a promote whose deps changed) can legitimately touch package-lock.json
// — platform-specific optional-dependency entries differ by OS/arch, and npm
// may reformat it. That is expected provisioning behavior, not an agent
// editing the live checkout, so it alone must never count as "dirty" for any
// safety/pre-flight check. Shared by assertRepoIntegrity (post-condition gate)
// and promote (pre-flight gate) so both treat lockfile-only drift identically.
export function meaningfulDirtyLines(dirty) {
  return (dirty || "")
    .split("\n")
    .filter((line) => line.trim() && !line.trim().endsWith("package-lock.json"));
}

/**
 * Delete a feature branch, but ONLY once git confirms its work is on `base`.
 *
 * THE ONE PLACE this decision is made. `git branch -D` is destructive and
 * irreversible from the caller's point of view, and twice in two days a branch
 * was deleted after a merge that had not happened — once on the strength of a
 * status string ("escalated" read as "merged"), once on "the pre-check found no
 * conflict" after a merge that refused to start. Both were fixed at the call
 * site that was looked at. A rule that lives at call sites is a rule a new call
 * site does not have.
 *
 * Returns whether the branch was deleted. An absent branch is not a failure —
 * there is nothing to clean up — but an UNMERGED one is reported through
 * `warnings`, because a caller that hears nothing concludes the cleanup worked.
 */
export async function deleteMergedBranch(repo, branch, base, warnings) {
  const root = repo?.root ?? REPO;
  const label = repo?.id ? `${repo.id}: ` : "";
  if (!(await refExists(root, `refs/heads/${branch}`))) return false;

  let merged = false;
  try {
    await git(["merge-base", "--is-ancestor", branch, base], root);
    merged = true;
  } catch (err) {
    // `--is-ancestor` exits 1 for "no" — the answer, not a fault. Any other
    // failure means git could not tell: keep the branch (the safe direction)
    // and say exactly that, instead of claiming it is not merged.
    if (err?.code !== 1) {
      const msg =
        `${label}could not tell whether ${branch} is merged into ${base} — keeping it. ` +
        `Nothing was deleted. git said: ${String(err?.stderr || err?.message || err).trim()}`;
      slog("warn", "mutate", msg);
      if (Array.isArray(warnings)) warnings.push(msg);
      return false;
    }
  }
  if (!merged) {
    const msg =
      `${label}${branch} is NOT merged into ${base} — keeping it. ` +
      `Nothing was deleted; the work is still on the branch. Merge it (or discard it deliberately) and retry.`;
    slog("warn", "mutate", msg);
    if (Array.isArray(warnings)) warnings.push(msg);
    return false;
  }
  const ok = await mutate(`${label}delete merged branch ${branch}`, () => git(["branch", "-D", branch], root), warnings);
  return ok !== undefined;
}

/**
 * Delete a feature branch BECAUSE THE USER ASKED TO THROW IT AWAY (discard).
 *
 * Deliberately unconditional, and deliberately a different name: discard means
 * "destroy this work", so consulting merged-ness here would refuse the one
 * operation whose whole purpose is to delete unmerged commits. Two verbs so a
 * reader can tell, at the call site, which one was meant.
 */
export async function deleteBranchForDiscard(repo, branch, warnings) {
  const root = repo?.root ?? REPO;
  const label = repo?.id ? `${repo.id}: ` : "";
  return mutate(`${label}delete branch ${branch}`, () => git(["branch", "-D", branch], root), warnings);
}
