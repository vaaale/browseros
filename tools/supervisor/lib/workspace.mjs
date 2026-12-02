import { promises as fs } from "node:fs";
import { pathExists } from "./fsutil.mjs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { WORKTREES, CANONICAL_DATA, FEATURE_BRANCH_SLUG } from "./config.mjs";
import { git, refExists, mutate, GIT_IDENTITY, deleteMergedBranch, deleteBranchForDiscard } from "./gitutil.mjs";
import { addWorktreeForBranch } from "./worktree.mjs";
import { listSpecStores, defaultBranchOf, coupledConflicts, resolveCoupledConflicts, clearCoupledBranchScope } from "./coupled-repos.mjs";
import { pushProjectBranch } from "./push.mjs";
import { clearActiveFeatureBranch, activeRunsOnBranch } from "./conversations.mjs";
import { slog, log } from "./log.mjs";

const exec = promisify(execFile);

// ---------------------------------------------------------------------------
// 053 — PROJECT WORKSPACES.
//
// A workspace owns one sentence: *a worktree of repository R, on branch B, at a
// deterministic path* — plus the two steps that make work in it survive
// (commit) and arrive (merge).
//
// WHY THIS IS NOT A FLAG ON preview.mjs. A PREVIEW is a workspace that
// additionally carries a running candidate build of BrowserOS: its data clone,
// its pooled port, its build state, its process. A registered project is a
// repository BOS DRIVES but does not HOST — nothing about it is installed,
// bundled, served or previewed — so every one of those fields is meaningless
// for it. Extending `provisionPreview` with a scope check would leave a
// function whose name promises a preview and whose first act is to decide
// whether to make one; that shape — one entry point silently meaning two
// things — is what produced the original defect, where a three.js game acquired
// a BrowserOS source worktree, a full copy of an 8.5 GB data directory and two
// `next build` runs.
//
// So the two modules share the worktree primitive (`addWorktreeForBranch`) and
// nothing else. There is no port on a workspace record, no data clone, no proc,
// no build state — absent from the object, not set to null. A field that can
// hold a port is a field something will eventually try to serve.
//
// THE THREE STEPS THAT ARE NOT BrowserOS-SPECIFIC, and were only ever inside
// BrowserOS-specific functions:
//
//   1. COMMIT. `buildAndStart` is what runs `git add -A` + `git commit` in a
//      worktree; the harness only stages. "A project needs no build" is true,
//      "a project needs nothing the build does" is false, and implementing the
//      first literally means every delegation silently discards itself at the
//      next worktree teardown.
//   2. SAFETY-COMMIT ON RESTART. `reconcileWorktrees` commits a dirty
//      BrowserOS worktree before reclaiming it at boot. A project worktree is
//      registered in a different repository and is invisible to that pass, so
//      `reconcileWorkspaces` below is its twin.
//   3. THE REUSE PREDICATE. See `isHealthyWorktree`'s `requireNodeModules`.
//
// A step is BrowserOS-specific if it is specific to BrowserOS, not if it
// happens to live in a BrowserOS-named function.

/** Every live workspace, keyed by branch. Runtime state only — a workspace is
 *  rediscoverable from disk (`reconcileWorkspaces`), so nothing here is
 *  persisted. */
const workspaces = new Map();

/** In-flight provisioning, so two concurrent `/workspace/begin` calls for one
 *  branch await the SAME work rather than racing `worktree add` on one path.
 *  Exactly the hazard `previewProvisioning` exists for, and reached the same
 *  way: parallel agent tool calls. */
const provisioning = new Map();

export const PROJECT_BRANCH_PREFIX = "prj/";

/**
 * The mirror image of `requireFeatureBranch`: `prj/` prefix, the SAME slug
 * rule.
 *
 * The mutual exclusion is the point (053 FR-002b). `requireFeatureBranch`
 * refuses everything here, and this refuses everything there, so neither guard
 * can be loosened to admit the other's branches — which is what makes a project
 * branch's exclusion from BrowserOS's preview, build, promote and reclamation
 * paths structural rather than a rule someone has to remember at four call
 * sites.
 */
export function requireProjectBranch(branch) {
  const ok =
    typeof branch === "string" &&
    branch.startsWith(PROJECT_BRANCH_PREFIX) &&
    FEATURE_BRANCH_SLUG.test(branch.slice(PROJECT_BRANCH_PREFIX.length));
  if (!ok) {
    throw new Error(
      `a project workspace requires a ${PROJECT_BRANCH_PREFIX}<kebab-name> branch with 1-4 lowercase ` +
        `dash-separated segments; got "${branch}". A bos/* branch belongs to BrowserOS and is handled by ` +
        `/__supervisor/begin, not here.`,
    );
  }
  return branch;
}

/** `<WORKTREES>/projects/<repoId>/<slug>`.
 *
 *  Repo and slug are encoded SEPARATELY so `prj/x` in two different projects
 *  cannot collide (FR-002c) — they are unrelated branches in unrelated
 *  repositories and nothing may conflate them. The `projects/` segment also
 *  keeps them clear of `<WORKTREES>/bos/`, which the BrowserOS worktree-dir
 *  reaper scans by prefix. */
export function workspacePath(repoId, branch) {
  return path.join(WORKTREES, "projects", repoId, branch.slice(PROJECT_BRANCH_PREFIX.length));
}

/** The project repository behind `repoId`, from the SAME discovery the rest of
 *  the Supervisor uses. `listSpecStores()` already resolves symlinks and
 *  reports the repo root (`root`) separately from the store root inside it, so
 *  there is no new discovery mechanism here and no second answer to "which
 *  repositories exist" (050's deliberate non-requirement). */
async function repoFor(repoId) {
  const store = (await listSpecStores()).find((s) => s.id === repoId);
  if (!store) {
    throw new Error(`no registered repository "${repoId}" — register it in Settings → Repositories first.`);
  }
  if (store.writable === false) {
    throw new Error(`repository "${repoId}" is read-only and cannot carry a feature branch.`);
  }
  // `kind: "project"` is what tells the shared conflict-escalation context that
  // this is a user's own repository rather than one of BOS's two.
  return { id: repoId, root: store.root, storeRoot: store.storeRoot, offset: store.offset, kind: "project" };
}

/** No workspace is recorded for a branch and none is on disk — the one
 *  genuinely absent case, told apart from any other failure to resolve. */
class NoWorkspaceError extends Error {
  constructor(branch) {
    super(`no project workspace is recorded for "${branch}", and none was found on disk.`);
  }
}

/** The workspace record for `branch`, re-resolved from disk when this process
 *  did not provision it (a Supervisor restart empties the map). */
async function resolve(branch, repoId) {
  const known = workspaces.get(branch);
  if (known && (!repoId || known.repoId === repoId)) return known;
  const id = repoId ?? (await discoverRepoId(branch));
  if (!id) throw new NoWorkspaceError(branch);
  const repo = await repoFor(id);
  const worktree = workspacePath(id, branch);
  const record = { branch, repoId: id, root: repo.root, worktree, repo };
  workspaces.set(branch, record);
  return record;
}

/** Which project holds `branch`, asked of the repositories themselves.
 *
 *  Deliberately NOT read from the branch-scope file: the scope is what a branch
 *  is FOR, and a ref is where it IS. After a restart the second question is the
 *  one a merge or discard has to answer, and git is the only thing that can. */
async function discoverRepoId(branch) {
  for (const store of await listSpecStores()) {
    if (store.writable === false) continue;
    // A broken repository is not the same as "the branch is not here": the
    // former means this search cannot answer, and swallowing it would attribute
    // the branch to the next repo that happens to have a same-named ref.
    const here = await refExists(store.root, `refs/heads/${branch}`).catch((e) => {
      slog("warn", "workspace", `could not read refs in ${store.id} while locating "${branch}": ${e?.message || e}`, { branch });
      return false;
    });
    if (here) return store.id;
  }
  return null;
}

/**
 * Provision (or resume) the worktree for `branch` in project `repoId`.
 *
 * Idempotent and de-duped. BrowserOS gets NO branch, NO worktree, NO data
 * clone, NO port and NO build from this call (FR-001) — not because those steps
 * are skipped here, but because this module has no access to them at all.
 */
export async function provisionWorkspace(branch, repoId) {
  requireProjectBranch(branch);
  const existing = workspaces.get(branch);
  if (existing && existing.repoId === repoId) {
    // Cheap re-check: the record is only trustworthy while its worktree is
    // still on disk. A merge or discard elsewhere removes it.
    if (await pathExists(path.join(existing.worktree, ".git"))) return existing;
    workspaces.delete(branch);
  }
  const key = `${repoId} ${branch}`;
  const inFlight = provisioning.get(key);
  if (inFlight) return inFlight;
  const work = _provisionWorkspace(branch, repoId);
  provisioning.set(key, work);
  try {
    return await work;
  } finally {
    provisioning.delete(key);
  }
}

async function _provisionWorkspace(branch, repoId) {
  const repo = await repoFor(repoId);
  const wt = workspacePath(repoId, branch);

  // Cut the branch from the repository's own DEFAULT branch when it does not
  // exist yet. `defaultBranchOf` asks the repository (origin/HEAD, then a
  // conventional name that actually exists, then the only local branch) rather
  // than guessing `master` — 050 FR-003b makes BOS a contributor to a repo it
  // does not own, and guessing is how that contract gets broken.
  if (!(await refExists(repo.root, `refs/heads/${branch}`))) {
    const base = await defaultBranchOf(repo.root);
    await git(["branch", branch, base], repo.root);
    slog("info", "workspace", `cut ${branch} from ${base} in ${repoId}`, { branch });
  }

  // The SHARED primitive — its `worktree prune`, stale-registration clearing
  // and teardown are the parts that have been got wrong before and must not be
  // re-derived. `hydrate: false` turns off node_modules linking AND the
  // node_modules requirement in its reuse check; see `isHealthyWorktree`.
  const worktree = await addWorktreeForBranch(branch, { repoRoot: repo.root, wtPath: wt, hydrate: false });

  const record = { branch, repoId, root: repo.root, worktree, repo };
  workspaces.set(branch, record);
  log(`workspace ${branch} provisioned for project ${repoId} at ${worktree}`);
  return record;
}

/**
 * Commit whatever the workspace holds onto its branch.
 *
 * THE STEP THAT IS NOT THE BUILD (FR-003d). This is a verbatim port of the
 * commit inside `buildAndStart` (build.mjs), including its two failure
 * policies, because both exist for reasons that have nothing to do with
 * building:
 *
 *   - a failed `git add` must ABORT rather than warn, because the `git commit`
 *     after it would then find nothing staged and take the harmless "nothing to
 *     commit" path — reporting a workspace as clean when its edits were never
 *     durably committed at all;
 *   - a real commit failure (anything but "nothing to commit") must abort for
 *     the same reason.
 *
 * Returns `{ committed, head }`. `committed: false` with a `head` is the
 * ordinary "the agent changed nothing" case and is not a failure.
 */
export async function commitWorkspace(branch, repoId) {
  requireProjectBranch(branch);
  const w = await resolve(branch, repoId);
  if (!(await pathExists(path.join(w.worktree, ".git")))) {
    throw new Error(`workspace for "${branch}" is not provisioned at ${w.worktree}; nothing to commit.`);
  }
  try {
    await git(["add", "-A"], w.worktree);
  } catch (e) {
    throw new Error(`failed to stage changes in ${w.worktree}: ${e?.message || e}`);
  }
  const dirty = await git(["status", "--porcelain"], w.worktree);
  if (!dirty) {
    return { committed: false, head: await git(["rev-parse", "HEAD"], w.worktree) };
  }
  try {
    await git([...GIT_IDENTITY, "commit", "-m", `project work (${branch})`], w.worktree);
  } catch (e) {
    const detail = String(e?.stderr || e?.stdout || e?.message || e || "");
    if (!/nothing to commit|no changes added/.test(detail)) {
      throw new Error(`failed to commit changes in ${w.worktree}: ${detail}`);
    }
  }
  const head = await git(["rev-parse", "HEAD"], w.worktree);
  slog("info", "workspace", `committed ${branch} in ${w.repoId} at ${head.slice(0, 8)}`, { branch });
  return { committed: true, head };
}

/** How many commits `branch` carries that its base does not — what a completion
 *  report says instead of a claim about a build. */
export async function workspaceCommitCount(branch, repoId) {
  const w = await resolve(branch, repoId);
  const base = await defaultBranchOf(w.root);
  // A count that cannot be read is reported as UNKNOWN, not as zero. "0 commits"
  // is a claim about the work — the shape of `projectUnitCount(...).catch(() => 0)`
  // telling a user a delete removes nothing when the count merely failed.
  const out = await git(["rev-list", "--count", `${base}..${branch}`], w.root).catch((e) => {
    slog("warn", "workspace", `could not count commits on ${branch} in ${w.repoId}: ${e?.message || e}`, { branch });
    return null;
  });
  return out === null ? null : Number(out) || 0;
}

/**
 * Merge `branch` into its repository's own default branch, push, and tear the
 * workspace down.
 *
 * The merge MECHANICS are the coupled-repo promote's, which are worth reusing:
 * a working-tree merge when the target is what the checkout is on, git plumbing
 * when it is not, and the shared conflict-escalation pipeline. What is NOT
 * reused is `promoteCoupled` itself, for four reasons the design review found by
 * reading it — three of which fail silently:
 *
 *   - it returns `void` and reports through a `warnings[]` array, so a caller
 *     cannot tell "merged" from "there was nothing to merge";
 *   - it returns silently when the branch ref is absent;
 *   - `coupledMergeTarget` merges into whatever the primary checkout has
 *     checked out, falling back to the default only on a detached HEAD. That is
 *     right for a repository BOS controls and wrong for one it contributes to;
 *   - `pushCoupledBase` → `runAutoPush` skips any remote without
 *     `autoPush: true`, which is EVERY repository 050 registers.
 *
 * Returns `{ merged, target, commits, push, warnings }`, with `push` one of
 * three distinguishable states (FR-005b).
 */
export async function mergeWorkspace(branch, repoId, onEscalate) {
  requireProjectBranch(branch);
  const w = await resolve(branch, repoId);
  const repo = w.repo ?? (await repoFor(w.repoId));
  const warnings = [];

  // An absent ref is a REFUSAL, by name. Answering `ok: true` for a merge of
  // nothing is the shape of every "it said it worked" report in this feature's
  // own incident.
  if (!(await refExists(repo.root, `refs/heads/${branch}`))) {
    return {
      merged: false,
      reason: `"${branch}" does not exist in ${repo.id}; there is nothing to merge.`,
      push: { status: "none", reason: "nothing was merged" },
      warnings,
    };
  }

  // REFUSED while a run is in flight on this branch (FR-005e). Checked before
  // the commit, not after: a delegation that is still writing would have its
  // half-written state committed by the step below and then merged.
  const running = await activeRunsOnBranch(branch);
  if (running.length) {
    const who = running.map((r) => `${r.agentId ?? "a run"} (${r.runId})`).join(", ");
    return {
      merged: false,
      reason:
        `"${branch}" has work in flight — ${who} — and merging would delete the branch and worktree it is ` +
        `writing into. Wait for it to finish, or stop it, then merge again.`,
      push: { status: "none", reason: "nothing was merged" },
      warnings,
    };
  }

  // Commit first, always. The teardown below removes the worktree, and an
  // uncommitted edit in it dies with it — so this is the last moment the work
  // can be saved, and it must happen before anything irreversible.
  if (await pathExists(path.join(w.worktree, ".git"))) {
    await commitWorkspace(branch, w.repoId);
  }

  const target = await defaultBranchOf(repo.root);
  // Counted BEFORE the merge, while the range still means something, and
  // reported as unknown rather than zero when it cannot be read.
  const commits = await git(["rev-list", "--count", `${target}..${branch}`], repo.root).catch((e) => {
    slog("warn", "workspace", `could not count commits on ${branch}: ${e?.message || e}`, { branch });
    return null;
  });

  const conflict = await coupledConflicts(repo, branch, target);
  if (conflict) {
    slog("warn", "workspace", `${branch} conflicts with ${target} in ${repo.id} — escalating`, { branch });
    const resolved = await resolveCoupledConflicts(repo, branch, onEscalate).catch((e) => ({
      ok: false,
      message: `escalation failed: ${e?.message || e}`,
    }));
    if (!resolved.ok) {
      // The branch and its worktree are LEFT ALONE. A conflict is not a reason
      // to destroy the work that conflicts.
      return {
        merged: false,
        target,
        reason: resolved.message ?? conflict,
        push: { status: "none", reason: "nothing was merged" },
        warnings,
        ...(resolved.sessionId ? { sessionId: resolved.sessionId } : {}),
        ...(resolved.conversationId ? { conversationId: resolved.conversationId } : {}),
      };
    }
  }

  await mergeIntoTarget(repo, branch, target);

  // Only now is anything removed. The worktree registration goes before the
  // branch delete, because a branch checked out in a worktree cannot be
  // deleted — the ordering that left branches undeletable on a later attempt.
  await mutate(`${repo.id}: remove workspace worktree ${w.worktree}`, () => git(["worktree", "remove", "--force", w.worktree], repo.root), warnings);
  await mutate(`${repo.id}: prune worktrees`, () => git(["worktree", "prune"], repo.root), warnings);
  await deleteMergedBranch(repo, branch, target, warnings);
  workspaces.delete(branch);
  await clearCoupledBranchScope(branch, warnings);
  // The branch no longer exists, so no conversation may go on claiming it
  // (053 FR-007a). Cleared at the source rather than filtered at read time:
  // filtering would leave the stale pointer in place and the next reader of it
  // wrong — and the next reader is what recreates the branch.
  await clearActiveFeatureBranch(branch, warnings);

  const push = await pushProjectBranch(repo.root, target, repo.id);
  if (push.status === "failed") {
    slog("error", "workspace", `${repo.id}: merged ${branch} into ${target} but the push FAILED: ${push.error}`, { branch });
  }

  log(`workspace ${branch} merged into ${repo.id}/${target} (push: ${push.status})`);
  return { merged: true, target, commits: commits === null ? null : Number(commits) || 0, push, warnings };
}

/**
 * Advance `target` to include `branch`, without ever committing the user's own
 * work as a side effect (FR-005f).
 *
 * A working-tree merge when `target` is what the repository has checked out:
 * git itself refuses when the merge would overwrite a dirty file, and otherwise
 * leaves unrelated uncommitted edits exactly as they were. Git plumbing when it
 * is not — the ref advances and the working directory is never touched at all,
 * which is also what makes a merge safe while the user is working on a
 * different branch of their own project.
 */
async function mergeIntoTarget(repo, branch, target) {
  // No symbolic ref = a detached HEAD, a documented and expected state that
  // simply means "no branch is checked out here", which routes to the plumbing
  // merge below. A real git failure must not be read that way, so it propagates.
  const head = await git(["symbolic-ref", "--short", "HEAD"], repo.root).catch((e) => {
    if (/not a symbolic ref|ref HEAD is not a symbolic ref/i.test(e?.message || "")) return null;
    throw e;
  });
  if (head === target) {
    await git([...GIT_IDENTITY, "merge", "--no-edit", branch], repo.root);
    slog("info", "workspace", `${repo.id}: merged ${branch} onto ${target}`, { branch });
    return;
  }
  const targetTip = await git(["rev-parse", target], repo.root);
  const branchTip = await git(["rev-parse", branch], repo.root);
  const mb = await git(["merge-base", target, branch], repo.root);
  if (mb === branchTip) {
    slog("info", "workspace", `${repo.id}: ${target} already contains ${branch}`, { branch });
    return;
  }
  if (mb === targetTip) {
    // Fast-forward: no merge commit, same result, and nothing to compute.
    await git(["update-ref", `refs/heads/${target}`, branchTip], repo.root);
    slog("info", "workspace", `${repo.id}: fast-forwarded ${target} to ${branch}`, { branch });
    return;
  }
  const { stdout } = await exec("git", ["merge-tree", "--write-tree", `--merge-base=${mb}`, targetTip, branchTip], {
    cwd: repo.root,
    maxBuffer: 8 * 1024 * 1024,
  });
  const treeSha = stdout.trim().split("\n")[0];
  const mergeCommit = await git(
    [...GIT_IDENTITY, "commit-tree", treeSha, "-p", targetTip, "-p", branchTip, "-m", `Merge ${branch}`],
    repo.root,
  );
  await git(["update-ref", `refs/heads/${target}`, mergeCommit], repo.root);
  slog("info", "workspace", `${repo.id}: merged ${branch} into ${target} via plumbing (${target} is not checked out)`, { branch });
}

/** Drop the project's branch and its worktree. Nothing of BrowserOS's is
 *  touched, and no other repository is visited — unlike `discardPreview`'s
 *  no-record path, which iterates every spec store and deletes the branch in
 *  each (preview.mjs). */
export async function discardWorkspace(branch, repoId) {
  requireProjectBranch(branch);
  const warnings = [];
  let w;
  try {
    w = await resolve(branch, repoId);
  } catch (err) {
    // Nothing recorded and no ref anywhere: discarding is already done. This is
    // the one genuinely absent case, and it is idempotent by design. Any other
    // failure to resolve is NOT "already discarded".
    if (!(err instanceof NoWorkspaceError)) throw err;
    return { ok: true, warnings };
  }
  const repo = w.repo ?? (await repoFor(w.repoId));
  await mutate(`${repo.id}: remove workspace worktree ${w.worktree}`, () => git(["worktree", "remove", "--force", w.worktree], repo.root), warnings);
  await mutate(`${repo.id}: prune worktrees`, () => git(["worktree", "prune"], repo.root), warnings);
  await fs.rm(w.worktree, { recursive: true, force: true }).catch((e) =>
    warnings.push(`${repo.id}: could not delete workspace directory ${w.worktree}: ${e?.message || e}`),
  );
  await deleteBranchForDiscard(repo, branch, warnings);
  workspaces.delete(branch);
  await clearCoupledBranchScope(branch, warnings);
  await clearActiveFeatureBranch(branch, warnings);
  log(`workspace ${branch} discarded from ${repo.id}${warnings.length ? ` — warnings: ${warnings.join("; ")}` : ""}`);
  return { ok: true, warnings };
}

/**
 * Boot pass: safety-commit every dirty project workspace, then reclaim the
 * directories whose branch has gone (FR-003e).
 *
 * The twin of `reconcileWorktrees`, which does this for BrowserOS worktrees and
 * cannot see these: a project workspace is registered in its OWN repository, so
 * `git worktree list` in BOS's repo never reports it, and
 * `reconcileWorktreeDirs`/`reconcileDataClones` both scan `<root>/bos` only.
 * Without this, a Supervisor restart during a delegation loses whatever that
 * delegation had not yet committed — the exact failure the BrowserOS pass was
 * written to stop, in the one place it does not reach.
 *
 * Deliberately conservative, matching its siblings: a directory is kept for
 * exactly as long as its branch exists, and the safety commit runs FIRST so
 * work in flight becomes a commit, which makes its branch unmerged, which
 * protects it.
 */
export async function reconcileWorkspaces() {
  const removed = [];
  const root = path.join(WORKTREES, "projects");
  let repoDirs;
  try {
    repoDirs = await fs.readdir(root, { withFileTypes: true });
  } catch (e) {
    if (e?.code !== "ENOENT") {
      slog("error", "reconcile", `cannot read the project workspace root ${root} — nothing reconciled this boot: ${e?.message || e}`);
    }
    return { removed };
  }

  // Contained like the workspace-root read above: nothing is reclaimed on the
  // strength of a listing that failed (a store it could not see would read as
  // deregistered), and the Supervisor still boots.
  let stores;
  try {
    stores = await listSpecStores();
  } catch (e) {
    slog("error", "reconcile", `project workspaces not reconciled this boot — ${e?.message || e}`);
    return { removed };
  }
  for (const repoDir of repoDirs) {
    if (!repoDir.isDirectory()) continue;
    const store = stores.find((s) => s.id === repoDir.name);
    if (!store) {
      // The repository was deregistered while a workspace existed. Its
      // directory is left in place rather than reclaimed: it may hold
      // uncommitted work and there is no longer a repository to commit it to.
      slog("warn", "reconcile", `project workspace directory ${path.join(root, repoDir.name)} has no registered repository — left alone`);
      continue;
    }
    let slugs;
    try {
      slugs = await fs.readdir(path.join(root, repoDir.name), { withFileTypes: true });
    } catch (e) {
      slog("error", "reconcile", `cannot read workspaces for ${repoDir.name}: ${e?.message || e}`);
      continue;
    }
    for (const slug of slugs) {
      if (!slug.isDirectory()) continue;
      const wt = path.join(root, repoDir.name, slug.name);
      const branch = `${PROJECT_BRANCH_PREFIX}${slug.name}`;
      const exists = await refExists(store.root, `refs/heads/${branch}`).catch((e) => {
        // A failed read must never be treated as "the branch is gone" — that
        // would reclaim a live workspace.
        slog("error", "reconcile", `could not check ${branch} in ${store.id}; leaving ${wt} alone: ${e?.message || e}`);
        return true;
      });
      if (exists) {
        await safetyCommit(store, branch, wt);
        continue;
      }
      try {
        await git(["worktree", "prune"], store.root);
        await fs.rm(wt, { recursive: true, force: true });
        removed.push(wt);
        slog("info", "reconcile", `reclaimed orphaned project workspace ${wt} (no such branch in ${store.id})`);
      } catch (e) {
        slog("error", "reconcile", `failed to reclaim project workspace ${wt}: ${e?.message || e}`);
      }
    }
  }
  return { removed };
}

/** Commit a dirty workspace so a restart cannot lose in-flight edits. Never
 *  throws — this runs at boot, where one unreadable workspace must not stop the
 *  Supervisor — but every failure is reported, because the whole point is that
 *  work is about to be at risk. */
async function safetyCommit(store, branch, wt) {
  if (!(await pathExists(path.join(wt, ".git")))) return;
  try {
    await git(["add", "-A"], wt);
    const dirty = await git(["status", "--porcelain"], wt);
    if (!dirty) return;
    await git([...GIT_IDENTITY, "commit", "-m", `project work (${branch}) — safety-net commit before supervisor restart`], wt);
    slog("info", "reconcile", `safety-committed dirty project workspace ${wt}`, { branch });
  } catch (e) {
    slog("error", "reconcile", `failed to safety-commit project workspace ${wt} — uncommitted work may be at risk: ${e?.message || e}`, { branch });
  }
}

/** Tests only — module state outlives a single test file's fixtures. */
export function __resetWorkspacesForTest() {
  workspaces.clear();
  provisioning.clear();
}

export { CANONICAL_DATA as WORKSPACE_DATA_DIR };
