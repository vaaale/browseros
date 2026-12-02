import "server-only";
import { execFile, type ExecFileError } from "@/lib/process";
import { listStores } from "@/lib/specs/stores";
import { branchCouplesStore, routedStore } from "@/lib/specs/branch-route";
import { getBranchScope } from "@/lib/specs/branch-scope";
import { listWritableMarketplaces } from "@/lib/marketplace/writable";
import type { ReconcileRepo } from "./types";

// The repositories a branch's spec reconciliation reads (008 FR-004), and their
// diff — worked out HERE, on base, from the branch's scope.
//
// They used to come from the caller: the Supervisor's notice named each
// `{ id, root, base, head }`, and the route took any non-empty strings, so a
// caller could run git in any directory and hand it options (`--output=…` as a
// base writes a file). Base now names them itself:
//
//   BOS's source (its main checkout)   always — every bos/* branch has one
//   every spec store the branch couples   branch-route.ts `branchCouplesStore`,
//                                          the rule base already shares with
//                                          the Supervisor's `coupledReposFor`
//   the marketplace a marketplace-item branch is tied to
//
// each compared from what its main checkout has checked out (the branch a
// promote merges into) to the commit `refs/heads/<branch>` names there. A
// coupled repository the branch has not been cut in changes nothing and is
// left out; BOS's source without the branch is refused.
//
// Every ref reaches git after `--end-of-options` and is resolved to a commit
// before it is diffed: nothing here is read as an option, whatever it holds.

/** A reconciliation that cannot be started — the caller's to fix (400). */
export class ReconcileRefused extends Error {}

const MAX_BUFFER = 64 * 1024 * 1024;

async function git(root: string, args: string[]): Promise<string> {
  return (await execFile("git", args, { cwd: root, maxBuffer: MAX_BUFFER })).stdout;
}

/** `ref`'s commit in `root`, or undefined when it names no commit there. */
export async function resolveCommit(root: string, ref: string): Promise<string | undefined> {
  if (!ref || ref.startsWith("-")) throw new ReconcileRefused(`"${ref}" is not a git ref`);
  try {
    return (await git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])).trim();
  } catch (err) {
    // `--verify --quiet`'s one "no": exit 1, nothing said. Anything else — not a
    // repository, git missing — is a failure.
    const e = err as ExecFileError;
    if (e.code === 1 && !String(e.stderr ?? "").trim()) return undefined;
    throw err;
  }
}

/** What the repository's main checkout has checked out: its branch, or `HEAD`
 *  when it is detached. */
async function checkedOut(root: string): Promise<string> {
  try {
    return (await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim();
  } catch (err) {
    // symbolic-ref's one "no": exit 1 — HEAD is detached.
    if ((err as ExecFileError).code === 1) return "HEAD";
    throw err;
  }
}

/** `root` as a ReconcileRepo for `branch`, or undefined when the branch is not there. */
async function repoOn(id: string, root: string, branch: string): Promise<ReconcileRepo | undefined> {
  const head = await resolveCommit(root, `refs/heads/${branch}`);
  if (!head) return undefined;
  const base = await checkedOut(root);
  const baseCommit = await resolveCommit(root, "HEAD");
  if (!baseCommit) throw new ReconcileRefused(`${id}: the main checkout at ${root} has no base commit.`);
  return { id, root, base, baseCommit, head };
}

/** Every repository `branch` couples, BOS's source (at `sourceRoot`) first. */
export async function reconcileReposOf(branch: string, sourceRoot: string): Promise<ReconcileRepo[]> {
  const source = await repoOn("bos", sourceRoot, branch);
  if (!source) throw new ReconcileRefused(`${branch} is not a branch of BrowserOS's source, so there is nothing to reconcile.`);
  const repos: ReconcileRepo[] = [source];
  for (const store of await listStores()) {
    if (store.owner === "item" || !(await branchCouplesStore(routedStore(store), branch))) continue;
    const repo = await repoOn(store.id, store.repoRoot, branch);
    if (repo) repos.push(repo);
  }
  const scope = await getBranchScope(branch);
  if (scope?.kind === "marketplace-item") {
    const mk = (await listWritableMarketplaces()).find((m) => m.id === scope.marketplaceId && m.isRepo);
    const repo = mk && (await repoOn(mk.id, mk.root, branch));
    if (repo) repos.push(repo);
  }
  return repos;
}

/** A repository's changes on the branch: `git diff --stat` and the patch. */
export async function repoDiff(repo: ReconcileRepo): Promise<string> {
  const range = `${repo.baseCommit}...${repo.head}`;
  const stat = await git(repo.root, ["diff", "--stat", "--end-of-options", range]);
  const patch = await git(repo.root, ["diff", "--end-of-options", range]);
  return `${stat}\n${patch}`;
}
