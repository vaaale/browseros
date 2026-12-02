// Where a branch write to user-specs lands in a unit test.
//
// Without a Supervisor — every unit test that does not fake one — a store's
// copy on a feature branch is a worktree of the store on that branch
// (src/lib/specs/branch-route.ts): a write on the branch lands THERE, and the
// base checkout never sees it until the branch is promoted. A test asserting
// what a branch write produced looks here, not in `specsRoot()/user-specs`.
import { selfWorktreePath, selfWorktreesBase } from "../../src/lib/specs/branch-route";

export function branchCopy(branch: string): string {
  return selfWorktreePath(selfWorktreesBase(), branch);
}
