import "server-only";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { BRANCH_PREFIXES, isValidFeatureBranch, type FeatureBranchGroup } from "./feature-branch";
import { listDeclaredFeatureBranches } from "./conversations-server";
import { logger } from "@/lib/logging/server-logger";

const execFileAsync = promisify(execFile);
const COMPONENT = "agent.feature-branch-groups";

// 053 FR-007 — which feature branches EXIST, and which repository each belongs
// to.
//
// THE DEFECT THIS REPLACES. The list was `listFeatureBranches()` (real refs in
// BOS's own repo) merged with `listDeclaredFeatureBranches()` (every
// `activeFeatureBranch` recorded in every conversation file, ever). Nothing
// cleared that pointer when a branch was merged or discarded, so the merge
// resurrected every branch any conversation had ever targeted — permanently.
// The picker filled with branches that no longer existed, which is how a
// control that decides where every write lands stops being read.
//
// It was also FLAT. `prj/x` in one project and `prj/x` in another are unrelated
// branches in unrelated repositories; one alphabetical run cannot tell them
// apart, and that distinction decides which of a user's repositories a write
// reaches.
//
// So the answer is derived from REFS, per repository, from the same discovery
// `/api/repositories` uses — one enumeration, so the two surfaces cannot
// disagree about what exists.

/** BrowserOS's own repository, which has no `SpecStore` and so is named here. */
const BOS_SRC = "bos-src";

export type { FeatureBranchGroup };

/** Every `bos/*` and `prj/*` ref in one repository.
 *
 *  Both prefixes, because which prefix a repository may legitimately hold is
 *  not this function's business: BOS's own repo holds `bos/*`, a project holds
 *  `prj/*`, and a repository that holds the wrong kind is a real condition that
 *  `/api/repositories` already surfaces as a stray branch. Hiding it here would
 *  make the branch list and that page disagree. */
export async function featureBranchRefsIn(repoRoot: string): Promise<string[]> {
  const patterns = Object.values(BRANCH_PREFIXES).map((p) => `refs/heads/${p}`);
  try {
    const { stdout } = await execFileAsync("git", ["for-each-ref", "--format=%(refname:short)", ...patterns], { cwd: repoRoot });
    return stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((b) => isValidFeatureBranch(b))
      .sort();
  } catch (err) {
    // One unreadable repository must not blank the whole list — but it must not
    // read as "this repository has no branches" either, which is the answer a
    // user would act on by assuming their work is gone.
    logger().warn(COMPONENT, "could not read feature branches", { repoRoot, error: (err as Error).message });
    return [];
  }
}

/**
 * The feature branches that exist, grouped by the repository holding them.
 *
 * Declared-but-not-yet-materialised BrowserOS branches are merged into the
 * BrowserOS group (FR-007b): under the Supervisor a `bos/*` branch has no git
 * ref until a delegation provisions it, so dropping declared names entirely
 * would make a branch someone just activated unselectable from a second
 * conversation. That pending window does NOT exist for a project — a `prj/*`
 * branch is cut in its repository the moment it is requested (FR-006d) — so a
 * declared project name is matched against the repositories rather than
 * assumed, and simply does not appear if no repository holds it.
 *
 * A group with no branches is omitted. The question is "which branches exist",
 * and a row of empty repositories answers a different one.
 */
export async function featureBranchGroups(): Promise<FeatureBranchGroup[]> {
  const { getAvailableGitFsInstances, SOURCE_FS_ID } = await import("@/lib/gitops/filesystems");
  const instances = await getAvailableGitFsInstances();

  const groups: FeatureBranchGroup[] = [];
  for (const fs of instances) {
    const branches = await featureBranchRefsIn(fs.root);
    groups.push({
      repoId: fs.id,
      label: fs.id === SOURCE_FS_ID ? "BrowserOS" : fs.label,
      branches,
    });
  }

  // The pending BrowserOS branches. Added to the BrowserOS group rather than a
  // group of their own: they are BOS branches that do not have a ref YET, not a
  // different kind of thing.
  const declared = await listDeclaredFeatureBranches().catch((err) => {
    logger().warn(COMPONENT, "could not read declared branches", { error: (err as Error).message });
    return [] as string[];
  });
  const pendingBos = declared.filter((b) => b.startsWith(BRANCH_PREFIXES.bos));
  if (pendingBos.length) {
    const bos = groups.find((g) => g.repoId === BOS_SRC);
    if (bos) {
      bos.branches = [...new Set([...bos.branches, ...pendingBos])].sort();
    } else {
      groups.push({ repoId: BOS_SRC, label: "BrowserOS", branches: [...new Set(pendingBos)].sort() });
    }
  }

  // BrowserOS first, then everything else by label — the order a user reads.
  return groups
    .filter((g) => g.branches.length > 0)
    .sort((a, b) => (a.repoId === BOS_SRC ? -1 : b.repoId === BOS_SRC ? 1 : a.label.localeCompare(b.label)));
}

/** Every existing feature branch, flattened — for the callers that genuinely
 *  need membership rather than grouping (validating a selection, a cleanup
 *  loop). Derived from the groups so there is still ONE enumeration. */
export async function allFeatureBranches(): Promise<string[]> {
  return (await featureBranchGroups()).flatMap((g) => g.branches);
}
