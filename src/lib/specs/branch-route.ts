import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { BRANCH_REQUIRED } from "./error-codes";
import { BRANCH_PREFIXES, isValidFeatureBranch } from "@/lib/agent/feature-branch";
import { getBranchScope } from "./branch-scope";
import { encodeBranchDir } from "./feature-id";
import { STORE_ROOT_KEEP, USER_STORE_ID, type SpecStore } from "./stores";
import { kindOf, type StoreKind } from "./store-kind";
import { commitOnSave } from "./store-git";
import { specsRoot } from "@/os/specs-dir";
import { orAbsent, pathExists } from "@/os/path-exists";
import { jailResolveReal } from "@/os/path-jail";
import { ensureRepo } from "@/lib/gitfs/store";
import { ensureWorktree, hasUncommitted, localBranches, pruneWorktree } from "@/os/fs/git-fs";
import {
  forgetBranch,
  supervisorBeginOrThrow,
  supervisorEnabled,
  supervisorWorkspaceBeginOrThrow,
} from "@/lib/devharness/supervisor";
import { logger } from "@/lib/logging/server-logger";

// THE branch route for a spec store: which feature branch an operation may use,
// where that branch's copy of the store is, and what may be written there.
//
// A spec store has two doors — Build Studio's spec API and the agent's
// `app_spec_*` tools (src/lib/dev/spec-fs.ts), and the VFS's `/Specs/<store>`
// and `/Projects/<id>` (src/os/fs/spec-fs.ts). AGENTS.md §1.3 (L) calls them
// two implementations of one contract that must be kept in sync, and they were
// not: the gate matched, but the ROUTING around it had drifted three ways
// (tests/specs/spec-doors-contract.test.ts quotes them). Keeping two copies in
// step is a discipline; calling one function is a fact. Both doors call this.
//
// THE RULES, stated once:
//
//  - A branch is a FEATURE branch (`bos/<name>`, `prj/<name>`) — checked before
//    it reaches git or the Supervisor, on reads as on writes.
//  - A write needs a writable store and a branch (BranchRequiredError), and
//    lands on the branch: never on the store's default branch.
//  - A store is on a branch only when the branch's SCOPE couples it — the
//    Supervisor's own rule (coupled-repos.mjs `coupledReposFor`): a `bos/*`
//    branch for BrowserOS (or unscoped) couples user-specs; a `repository`
//    branch couples that repository; a marketplace-item branch couples no
//    directory store. A store the branch does not couple is READ from base —
//    its content is not on the branch, which is a fact, not a fallback — and
//    WRITTEN never.
//  - Under the Supervisor a coupled store's branch copy is the Supervisor's
//    mount; a mount that is missing, or a `begin` that failed, FAILS the read
//    and the write, naming the branch and the cause (038 FR-015: reads go
//    through the same branch as writes). Base is never read in its place.
//  - Without a Supervisor the branch copy is a worktree of the store's repo on
//    the branch, which a write creates. A read before any write finds the
//    branch not yet cut in this store — its content IS base's, so base is read.
//  - A write lands inside a Project (a folder at the store root), or on a file
//    the store keeps at its root (STORE_ROOT_KEEP), where the store has folder
//    Projects at all; and never inside `.git`, in any store.
//
// Item-owned stores are reached by one door only (dev/spec-fs.ts), which routes
// them to the branch's marketplace mount itself; the gate, the path rule and
// the frozen sections they pass through are these.

const COMPONENT = "specs.branch-route";

// ── Refusals ─────────────────────────────────────────────────────────────────

/** A write was attempted against a writable store with no feature branch active.
 *
 *  A CLASS rather than a bare `Error` because this failure has two audiences
 *  with irreconcilable needs, and for a while only one of them was served.
 *
 *  The message below is written for an AGENT, deliberately: a sub-agent that
 *  hits this mid-run has no way to guess the recovery, and the observed failure
 *  was one stalling while it searched its tool list for something that would
 *  create a branch. So it names the tool, the argument, and the retry.
 *
 *  A HUMAN in Build Studio was shown that same text — instructions for a tool
 *  they do not have, about a step the branch dropdown in front of them already
 *  performs. `code` lets the UI recognise this case and say what a person can
 *  actually act on, without parsing the prose. */
export class BranchRequiredError extends Error {
  readonly code = BRANCH_REQUIRED;
  constructor(readonly storeId: string) {
    super(
      `Store "${storeId}" needs an active feature branch before it can be edited. ` +
        `Call dev_branch_request (task = a one-line description of this work), wait for the user to confirm the branch name, then retry this exact write. ` +
        `Do not look for another tool and do not skip the write.`,
    );
    this.name = "BranchRequiredError";
  }
}

/** A write to a store that is not writable at all — `bos-system-specs` — on a
 *  branch or not. A branch is not a way in. */
export class StoreReadOnlyError extends Error {
  constructor(readonly storeId: string) {
    super(`Spec store "${storeId}" is read-only; it cannot be edited.`);
    this.name = "StoreReadOnlyError";
  }
}

/** The branch is not a feature branch. It would otherwise be handed to `git
 *  worktree add` and to the Supervisor as given — `--orphan` is an option there,
 *  `bos/../x` a path. */
export class NotAFeatureBranchError extends Error {
  constructor(readonly branch: string) {
    super(
      `"${branch}" is not a feature branch (bos/<name> or prj/<name>, one to four lowercase words); ` +
        `no spec store is read or written through it.`,
    );
    this.name = "NotAFeatureBranchError";
  }
}

/** The branch does not couple this store, so nothing may be written to it on
 *  that branch — writing would branch a repository the branch is not for. */
export class StoreNotOnBranchError extends Error {
  constructor(
    readonly storeId: string,
    readonly branch: string,
    readonly why: string,
  ) {
    super(
      `Spec store "${storeId}" is not part of branch "${branch}" (${why}), so it cannot be edited on it. ` +
        `Work on it on a branch for it — dev_branch_request, naming this store.`,
    );
    this.name = "StoreNotOnBranchError";
  }
}

/** The branch's copy of a store it couples is not there: the Supervisor's
 *  mount is missing, or its `begin` failed. Never answered with base. */
export class BranchNotMountedError extends Error {
  constructor(
    readonly storeId: string,
    readonly branch: string,
    cause: string,
    options?: { cause?: unknown },
  ) {
    super(`Spec store "${storeId}" is not mounted on branch "${branch}": ${cause}`, options);
    this.name = "BranchNotMountedError";
  }
}

/** A write that is not inside a Project — a loose file at the store's root,
 *  or the root itself. */
export class OutsideProjectError extends Error {
  constructor(
    readonly storeId: string,
    readonly rel: string,
  ) {
    super(
      rel
        ? `Cannot write "${rel}" directly at the root of store "${storeId}" — writes must target a file inside a Project.`
        : `Cannot write the root of store "${storeId}" itself — writes must target a file inside a Project.`,
    );
    this.name = "OutsideProjectError";
  }
}

/** A write into `.git` — git's own metadata. A hook written there runs on the
 *  commit that follows the write. */
export class GitMetadataPathError extends Error {
  constructor(
    readonly storeId: string,
    readonly rel: string,
  ) {
    super(`"${storeId}/${rel}" is inside .git, git's own metadata; no spec write may reach it.`);
    this.name = "GitMetadataPathError";
  }
}

// ── The store, as routing sees it ────────────────────────────────────────────

/** What the route needs to know about a store — facts both doors have. */
export interface RoutedStore {
  id: string;
  /** The base checkout's git root. */
  repoRoot: string;
  /** The store's content root within its repo (`""` when the store IS it). */
  repoOffset: string;
  writable: boolean;
  /** Decides which branches couple it and whether it has folder Projects. */
  kind: StoreKind;
}

export function routedStore(store: SpecStore): RoutedStore {
  return { id: store.id, repoRoot: store.repoRoot, repoOffset: store.repoOffset, writable: store.writable, kind: kindOf(store) };
}

/** Where self-provisioned branch worktrees live without a Supervisor. */
export function selfWorktreesBase(): string {
  return path.join(specsRoot(), ".worktrees");
}

/** The self-provisioned worktree of `branch`, under `base`. */
export function selfWorktreePath(base: string, branch: string): string {
  return path.join(base, encodeBranchDir(branch));
}

export interface RouteEnv {
  /** Default `selfWorktreesBase()`. */
  worktreesBase?: string;
  /** Commit whatever a self-provisioned worktree holds before the Supervisor
   *  takes the branch over. Default: commit its content root if dirty. */
  flushSelf?: (gitRoot: string) => Promise<void>;
}

// ── The gate ─────────────────────────────────────────────────────────────────

/** Refuse a branch that is not a feature branch. */
export function assertFeatureBranch(branch: string): void {
  if (!isValidFeatureBranch(branch)) throw new NotAFeatureBranchError(branch);
}

/** THE store write gate: a writable store, and a feature branch. Returns why it
 *  would refuse, or undefined — for a caller that reports writability. */
export function storeWriteRefusal(store: { id: string; writable: boolean }, branch?: string): Error | undefined {
  if (!store.writable) return new StoreReadOnlyError(store.id);
  if (!branch) return new BranchRequiredError(store.id);
  if (!isValidFeatureBranch(branch)) return new NotAFeatureBranchError(branch);
  return undefined;
}

/** Why `branch` does not couple `store`, or undefined when it does. The
 *  Supervisor's rule (coupled-repos.mjs `coupledReposFor`), and the tree's
 *  (pipeline.ts `storeIsOnBranch`). */
async function notCoupled(store: RoutedStore, branch: string): Promise<string | undefined> {
  if (!store.writable) return "it is read-only, and never on a branch";
  const scope = await getBranchScope(branch);
  if (scope?.kind === "repository") {
    return store.id === scope.repoId ? undefined : `the branch is for the repository "${scope.repoId}"`;
  }
  if (branch.startsWith(BRANCH_PREFIXES.project)) {
    return store.kind === "arbitrary" ? undefined : "a project branch belongs to a registered project's repository";
  }
  if (scope?.kind === "marketplace-item") return `the branch is for an item in the marketplace "${scope.marketplaceId}"`;
  return store.id === USER_STORE_ID ? undefined : `a BrowserOS branch couples ${USER_STORE_ID}`;
}

/** Does `branch` couple `store` — is the store on that branch at all? THE rule
 *  above, for a caller that needs the set rather than a refusal (spec
 *  reconciliation's repositories, reconcile/repos.ts). */
export async function branchCouplesStore(store: RoutedStore, branch: string): Promise<boolean> {
  return (await notCoupled(store, branch)) === undefined;
}

/** Does the store keep Projects as folders at its root? (store-kind.ts:
 *  `projectsAre`) — an item is itself a project, and a registered repository
 *  is one project, so neither has a root that only Projects may occupy. */
function hasFolderProjects(store: RoutedStore): boolean {
  return store.kind === "user-specs" || store.kind === "marketplace" || store.kind === "system";
}

function segmentsOf(rel: string): string[] {
  const norm = path.posix.normalize((rel ?? "").replace(/\\/g, "/")).replace(/^\/+/, "");
  return norm === "." ? [] : norm.split("/").filter(Boolean);
}

/** THE path rule for a write. `kind` is what is written there: a file, or a
 *  directory (a Project folder itself — created, renamed or removed). */
export function assertWritablePath(store: RoutedStore, rel: string, kind: "file" | "dir"): void {
  const segs = segmentsOf(rel);
  if (segs.includes(".git")) throw new GitMetadataPathError(store.id, segs.join("/"));
  if (segs.length === 0) throw new OutsideProjectError(store.id, "");
  if (!hasFolderProjects(store)) return;
  // One segment is the store's root level: a Project folder, or a file the
  // store keeps there (its manifest, overview) — anything else is loose.
  if (segs.length === 1 && kind === "file" && !STORE_ROOT_KEEP.has(segs[0])) {
    throw new OutsideProjectError(store.id, segs[0]);
  }
}

// ── Routing ──────────────────────────────────────────────────────────────────

/** The branch's copy of `store` under the Supervisor: its mount, or a refusal
 *  naming the branch and why. */
async function mountedGitRoot(store: RoutedStore, branch: string): Promise<string> {
  if (branch.startsWith(BRANCH_PREFIXES.project)) {
    // A project's branch is a WORKSPACE — a worktree of the project's own
    // repository — not a BrowserOS preview's coupled mount (053).
    let worktree: string;
    try {
      ({ worktree } = await supervisorWorkspaceBeginOrThrow(branch, store.id));
    } catch (err) {
      throw new BranchNotMountedError(store.id, branch, (err as Error).message, { cause: err });
    }
    if (await pathExists(worktree)) return worktree;
    throw new BranchNotMountedError(store.id, branch, `the workspace ${worktree} did not materialise`);
  }
  let begun: Awaited<ReturnType<typeof supervisorBeginOrThrow>>;
  try {
    begun = await supervisorBeginOrThrow(branch);
  } catch (err) {
    // The real cause — a git credential, the network — travels on, with the
    // branch it was for. Never replaced by base.
    throw new BranchNotMountedError(store.id, branch, (err as Error).message, { cause: err });
  }
  const mount = path.join(begun.worktree, "specs", store.id);
  if (await pathExists(mount)) return mount;
  // The provisioning answer is memoised; if the worktree it named is gone the
  // memo is what has to go, or every later call repeats this against a path
  // that will never appear. A mount missing from a worktree that IS there is a
  // real provisioning failure.
  if (!(await pathExists(begun.worktree))) forgetBranch(branch);
  throw new BranchNotMountedError(store.id, branch, begun.mountErrors?.[store.id] ?? "mount did not complete for an unknown reason");
}

/** Commit a self-provisioned worktree's content if dirty — the default
 *  `flushSelf`. */
async function commitIfDirty(store: RoutedStore, gitRoot: string): Promise<void> {
  const content = store.repoOffset ? path.join(gitRoot, store.repoOffset) : gitRoot;
  if (await hasUncommitted(content, store.repoOffset !== "")) {
    await commitOnSave(content, "spec: commit pending edits before the Supervisor takes the branch");
  }
}

/** Under the Supervisor its mount is the ONLY write root. A self-provisioned
 *  worktree of the same branch (standalone dev, or a Supervisor outage) holds
 *  the branch checked out, so the Supervisor's `git worktree add` would fail
 *  "already used by worktree" forever after: commit it, then remove it. The
 *  commits are on the branch ref, so nothing is lost. A commit that FAILS stops
 *  the hand-off — the removal is `--force`, and would delete exactly the edits
 *  the commit could not keep. */
async function handOffSelfWorktree(store: RoutedStore, branch: string, env: RouteEnv): Promise<void> {
  const self = selfWorktreePath(env.worktreesBase ?? selfWorktreesBase(), branch);
  if (!(await pathExists(self))) return;
  logger().debug(COMPONENT, "handing a self-provisioned worktree over to the Supervisor", { storeId: store.id, branch, self });
  await (env.flushSelf ? env.flushSelf(self) : commitIfDirty(store, self));
  await pruneWorktree(store.repoRoot, self);
}

/** The GIT ROOT a READ of `store` on `branch` resolves to, or undefined for
 *  the base checkout (no branch; a read-only store; a store the branch does not
 *  couple; standalone, a branch not yet cut in this store). Throws for a
 *  branch that is not a feature branch, and — under the Supervisor — for a
 *  coupled store whose mount is missing or whose begin failed. */
export async function branchReadRoot(store: RoutedStore, branch: string | undefined, env: RouteEnv = {}): Promise<string | undefined> {
  if (!branch) return undefined;
  assertFeatureBranch(branch);
  if (await notCoupled(store, branch)) return undefined;
  if (supervisorEnabled()) return mountedGitRoot(store, branch);
  const self = selfWorktreePath(env.worktreesBase ?? selfWorktreesBase(), branch);
  if (await pathExists(self)) return self;
  if (!(await pathExists(path.join(store.repoRoot, ".git")))) return undefined;
  // Cut in this store already (an earlier worktree since removed): read it.
  // Not cut yet: the branch will be cut from base, so base IS its content.
  if (!(await localBranches(store.repoRoot)).includes(branch)) return undefined;
  return ensureWorktree(store.repoRoot, self, branch);
}

/** The GIT ROOT a WRITE of `store` on `branch` lands in. The gate has passed.
 *  Refuses a store the branch does not couple. */
async function branchWriteRoot(store: RoutedStore, branch: string, env: RouteEnv): Promise<string> {
  const why = await notCoupled(store, branch);
  if (why) throw new StoreNotOnBranchError(store.id, branch, why);
  if (supervisorEnabled()) {
    await handOffSelfWorktree(store, branch, env);
    return mountedGitRoot(store, branch);
  }
  await ensureRepo(store.repoRoot);
  return ensureWorktree(store.repoRoot, selfWorktreePath(env.worktreesBase ?? selfWorktreesBase(), branch), branch);
}

/** One path a write touches. `existing` is whatever is at the path now (a
 *  remove, a rename's source); `like-source` is a rename's target, which will
 *  be what the source is. */
export interface WriteTarget {
  rel: string;
  kind: "file" | "dir" | "existing" | "like-source";
}

export interface PreparedWrite {
  branch: string;
  /** The branch copy's git root — what is committed. */
  gitRoot: string;
  /** The store's content root inside it — what `rel` is relative to. */
  contentRoot: string;
}

/**
 * THE write preparation, for every write into a store through either door: the
 * gate, the route, the path rule, a method's frozen sections — in that order,
 * so a refusal that needs no disk makes no worktree.
 *
 * `route` replaces the directory-store routing for an item-owned store (its
 * branch copy is the item's folder in the branch's marketplace mount —
 * dev/spec-fs.ts `branchItemStoreRoot`); everything else applies unchanged.
 */
export async function prepareStoreWrite(
  store: RoutedStore,
  branch: string | undefined,
  targets: WriteTarget[],
  env: RouteEnv & { route?: (branch: string) => Promise<{ gitRoot: string; contentRoot: string }> } = {},
): Promise<PreparedWrite> {
  const refusal = storeWriteRefusal(store, branch);
  if (refusal) throw refusal;
  const b = branch as string;
  for (const t of targets) {
    if (t.kind === "file" || t.kind === "dir") assertWritablePath(store, t.rel, t.kind);
    else assertWritablePath(store, t.rel, "dir"); // the parts that need no disk: .git, the root itself
  }
  const { gitRoot, contentRoot } = env.route
    ? await env.route(b)
    : await branchWriteRoot(store, b, env).then((root) => ({ gitRoot: root, contentRoot: path.join(root, store.repoOffset) }));
  let sourceKind: "file" | "dir" = "file";
  for (const t of targets) {
    if (t.kind === "existing") {
      // The entry itself, through the one jail (src/os/path-jail.ts) both doors
      // use — never probed through a link planted in its parents.
      const at = await jailResolveReal(contentRoot, t.rel, { what: "store root", where: `${store.id}/${t.rel}`, entry: true });
      const st = await orAbsent(fs.lstat(at));
      sourceKind = st?.isDirectory() ? "dir" : "file";
      assertWritablePath(store, t.rel, sourceKind);
    } else if (t.kind === "like-source") {
      assertWritablePath(store, t.rel, sourceKind);
    }
  }
  // A method's frozen sections (047 FR-009, 081 D2). Dynamic: the spec layer
  // imports both doors.
  const { assertEditablePath } = await import("./pipeline");
  for (const t of targets) await assertEditablePath(`${store.id}/${segmentsOf(t.rel).join("/")}`, b);
  return { branch: b, gitRoot, contentRoot };
}
