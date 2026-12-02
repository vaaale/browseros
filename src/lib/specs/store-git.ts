import "server-only";
import { execFile as exec } from "@/lib/process";
import { commitAll, commitScoped, ownsRepo } from "@/lib/gitfs/store";
import { logger } from "@/lib/logging/server-logger";
import { getGitIdentity } from "@/lib/config/store";
import { branchesOnDisk, currentBranchOnDisk } from "@/lib/gitfs/refs";

// Per-store git operations for spec versioning (018-external-spec-store,
// reworked by 020-branch-coupled-specs). Direct edits commit-on-save to the
// store's default branch. In-progress feature work lives on `bos/*` DRAFT
// branches — created by the Supervisor as store worktrees coupled to the code's
// feature branch — which this module reads (list/diff/show) WITHOUT checking
// anything out, so base can render drafts from any branch. Promote/discard of
// draft branches is the Supervisor's job (coupled to the code promote); the old
// global `spec-candidate` branch is retired.

const DRAFT_BRANCH = /^bos\/[a-z0-9/-]+$/;

// A local identity so commits never fail on a machine with no global git
// config. Sourced from Settings → Versions (defaults to "BrowserOS" <bos@localhost>).
async function identityArgs(): Promise<string[]> {
  const { name, email } = await getGitIdentity();
  return ["-c", `user.name=${name}`, "-c", `user.email=${email}`];
}

async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", [...(await identityArgs()), ...args], {
    cwd: root,
    timeout: 20_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trim();
}

// EVERY path in and out of this module is STORE-RELATIVE — relative to the
// `root` the caller passes, which is the store's content root, not necessarily
// its repo root. A store root may be a SUBDIRECTORY of its repo (050: a
// registered repository keeps its specs where the framework's CLI expects them,
// `<repo>/openspec`), and the two git commands used here disagree by default:
//
//   git ls-tree -r <ref>      scopes to the cwd prefix AND strips it
//   git diff --name-only      ignores the cwd entirely, repo-relative paths
//
// `draftOnBranch` (pipeline.ts) intersects the two listings, so that disagreement
// made the intersection empty for every offset store — the draft-branch overlay
// grafted nothing and an OpenSpec change written on a feature branch never
// appeared in the Build Studio sidebar at all. `--relative` below is what makes
// diff speak the same vocabulary; it also scopes the diff to the store, so a
// repository branch that only touches source code is correctly NOT a spec draft.
const RELATIVE = "--relative";

function requireDraftBranch(branch: string): string {
  if (!DRAFT_BRANCH.test(branch)) throw new Error(`Not a draft branch: "${branch}" (expected bos/<name>).`);
  return branch;
}

/** The store's default branch = its canonical checkout (drafts live in worktrees). */
/** What a draft branch is compared against when the store's HEAD is
 *  detached — the one case with no current branch to name. */
const DETACHED_BASE = "master";

/** The store's current branch — read from its ref files (src/lib/gitfs/refs.ts:
 *  a git spawn costs ~500 ms in BOS's server), asking git only for refs it does
 *  not keep as files. */
async function defaultBranch(root: string): Promise<string> {
  const onDisk = await currentBranchOnDisk(root);
  if (onDisk !== undefined) return onDisk ?? DETACHED_BASE;
  try {
    return await git(root, ["symbolic-ref", "--short", "HEAD"]);
  } catch (err) {
    // symbolic-ref's one expected "no": HEAD is detached.
    if (/is not a symbolic ref/.test(String((err as { stderr?: unknown }).stderr ?? ""))) return DETACHED_BASE;
    throw err;
  }
}

/** Commit-on-save for direct (base-side) edits — all writable stores. An
 *  item-owned store's root is a subdirectory of an already-initialized repo
 *  (the item's `spec/` folder inside its marketplace), not a repo root itself —
 *  route those through `commitScoped` so the save is pathspec-jailed to the
 *  item and never `git init`s a stray nested repo or sweeps in a sibling
 *  item's unrelated changes. */
export async function commitOnSave(root: string, message: string): Promise<void> {
  if (await ownsRepo(root)) {
    await commitAll(root, message);
  } else {
    await commitScoped(root, message);
  }
}

/** Draft branches (`bos/*`) whose tree differs from the store's default branch. */
export async function listDraftBranches(root: string): Promise<string[]> {
  // From the ref files — no git process for the common answer, "none" (see
  // defaultBranch). A store whose branches cannot be read is contained: the
  // tree still renders, without drafts, and the cause is logged.
  let names: string[];
  try {
    names =
      (await branchesOnDisk(root, "bos/")) ??
      (await git(root, ["branch", "--list", "bos/*", "--format=%(refname:short)"])).split("\n").map((s) => s.trim()).filter(Boolean);
  } catch (e) {
    logger().warn("specs.store-git", `failed to list draft branches in ${root}`, { error: (e as Error).message });
    return [];
  }
  const candidates = names.filter((b) => DRAFT_BRANCH.test(b));
  if (candidates.length === 0) return [];
  const base = await defaultBranch(root);
  const drafts: string[] = [];
  for (const b of candidates) {
    // A real `diff` failure must not be treated the same as "no changes" —
    // that silently hides an existing draft branch from the list, making it
    // look like the work was never done. Only an actually-empty diff means
    // "no changes"; a failed command still counts the branch as a draft.
    try {
      const diff = await git(root, ["diff", "--name-only", RELATIVE, `${base}...${b}`]);
      if (diff) drafts.push(b);
    } catch (e) {
      logger().warn("specs.store-git", `failed to diff draft branch ${b} against ${base} in ${root}`, { error: (e as Error).message });
      drafts.push(b);
    }
  }
  return drafts;
}

/** Files changed on a draft branch since it diverged from the default branch,
 *  STORE-relative (see the note on RELATIVE above). */
export async function draftChangedFiles(root: string, branch: string): Promise<string[]> {
  requireDraftBranch(branch);
  const base = await defaultBranch(root);
  const out = await git(root, ["diff", "--name-only", RELATIVE, `${base}...${branch}`]);
  return out.split("\n").map((s) => s.trim()).filter(Boolean);
}

/** All files under a directory as they exist ON a draft branch — a full listing
 *  (not a diff), so the tree matches the branch/worktree including artifacts that
 *  are unchanged since the fork point. `dir` is store-relative (e.g. a feature
 *  id), and so are the returned paths. */
export async function listBranchDirFiles(root: string, branch: string, dir: string): Promise<string[]> {
  requireDraftBranch(branch);
  const clean = dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean || clean.split("/").some((seg) => seg === ".." || seg.startsWith("-"))) return [];
  const out = await git(root, ["ls-tree", "-r", "--name-only", branch, "--", `${clean}/`]);
  return out.split("\n").map((s) => s.trim()).filter(Boolean);
}

/** Every file in the WHOLE store as it exists on a draft branch — no `dir`
 *  filter. Used to find feature leaves (dirs directly containing spec.md) at
 *  any depth under a project (033), since a changed file's nearest ancestor
 *  leaf can't be assumed to be its first path segment anymore.
 *
 *  STORE-relative, and scoped to the store: `ls-tree` run inside a repo
 *  SUBDIRECTORY lists that subtree only, with the prefix stripped. That is the
 *  vocabulary `draftChangedFiles` was taught to match, not the other way
 *  round — the store is what callers address, not the repo. */
export async function listAllBranchFiles(root: string, branch: string): Promise<string[]> {
  requireDraftBranch(branch);
  const out = await git(root, ["ls-tree", "-r", "--name-only", branch]);
  return out.split("\n").map((s) => s.trim()).filter(Boolean);
}

/** Read a file's content at a draft branch (no checkout). `rel` must already be
 *  store-jailed by the caller (spec-fs). */
export async function readFileAtBranch(root: string, branch: string, rel: string): Promise<string> {
  requireDraftBranch(branch);
  return readFileAtRef(root, branch, rel);
}

/** Read a file's content at ANY historical ref (a commit sha, tag, or branch
 *  of any kind — not just a `bos/*` draft branch) — no checkout. Used for
 *  history browsing (037-project-layer): a store is one on-disk repo, so
 *  `git show` can read any commit in its object DB regardless of which
 *  branch (if any) currently points at it. `rel` must already be
 *  store-jailed by the caller (spec-fs). */
export async function readFileAtRef(root: string, ref: string, rel: string): Promise<string> {
  const norm = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm || norm.split("/").some((seg) => seg === ".." || seg.startsWith("-"))) {
    throw new Error(`Invalid path for ref read: "${rel}"`);
  }
  if (/^-/.test(ref)) throw new Error(`Invalid ref: "${ref}"`);
  return git(root, ["show", `${ref}:${norm}`]);
}

/** Is this `git show <ref>:<path>` failure the answer "that ref has no such
 *  path" — and not a missing ref, a damaged repo, or git failing to run? */
export function isAbsentAtRef(err: unknown): boolean {
  // execFile's error carries git's stderr; a plain Error never does.
  const stderr = (err as { stderr?: unknown } | undefined)?.stderr;
  return typeof stderr === "string" && /fatal: path '.*' (does not exist in|exists on disk, but not in) '/.test(stderr);
}
