// A branch is destroyed only once git says the merge landed — at every site,
// not at the ones that happened to be audited.
//
// Twice in two days a feature branch was force-deleted after a merge that never
// happened. `bos/okf-kb-redesign` (2026-10-09) died on a status string; three
// weeks of item work survived only as a dangling commit.
// `bos/okf-auto-ingest-e2e` (2026-10-10) died on "no conflict found" after a
// merge that had refused to start, and was recovered the same way.
//
// Each was fixed where it was found. That is the problem: `git branch -D` is
// called from four places across the Supervisor and the rule lives in the
// reviewer's head at each one. The first fix hardened `resolveCoupledConflicts`
// and the second `promoteCoupled`'s catch — two doors of the same house, with
// no lock on the house.
//
// `deleteMergedBranch` is that lock: it ASKS git before deleting, so a new call
// site cannot get this wrong by omission. Deliberate destruction (discard) keeps
// its own unconditional function, because naming is the whole point — a reader
// can see which one a line is calling.
//
//   node --test tests/supervisor/delete-merged-branch.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSupervisorEnv, git } from "./_data-helpers.mjs";

const env = makeSupervisorEnv("delete-merged-");
const { deleteMergedBranch, deleteBranchForDiscard } = await import("../../tools/supervisor/lib/gitutil.mjs");
const { initLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);

/** A repo with `base`, and `branch` holding one commit that is NOT on it. */
function repoWithUnmergedBranch(name) {
  const root = join(env.dataDir, name);
  git(env.dataDir, ["init", "-q", "-b", "main", name]);
  writeFileSync(join(root, "a.txt"), "base\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "base"]);
  git(root, ["checkout", "-q", "-b", "bos/testfixture-work"]);
  writeFileSync(join(root, "a.txt"), "the feature's work\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "work"]);
  git(root, ["checkout", "-q", "main"]);
  return root;
}

test("an UNMERGED branch is not deleted, and the refusal is reported", async () => {
  const root = repoWithUnmergedBranch("unmerged");
  const tip = git(root, ["rev-parse", "bos/testfixture-work"]);
  const warnings = [];

  const deleted = await deleteMergedBranch({ id: "user-apps", root }, "bos/testfixture-work", "main", warnings);

  assert.equal(deleted, false, "it must say it did not delete");
  assert.equal(git(root, ["rev-parse", "bos/testfixture-work"]), tip, "and the branch is still there");
  assert.match(
    warnings.join(" | "),
    /not merged|NOT merged/,
    "silence here is how a caller concludes the cleanup worked",
  );
});

test("a merged branch is deleted, exactly as before", async () => {
  const root = repoWithUnmergedBranch("merged");
  git(root, ["-c", "user.name=t", "-c", "user.email=t@t", "merge", "--no-edit", "bos/testfixture-work"]);
  const warnings = [];

  const deleted = await deleteMergedBranch({ id: "user-apps", root }, "bos/testfixture-work", "main", warnings);

  assert.equal(deleted, true);
  assert.throws(() => git(root, ["rev-parse", "--verify", "refs/heads/bos/testfixture-work"]));
  assert.deepEqual(warnings, [], "a clean deletion is not news");
});

test("discard deletes unconditionally — and is a DIFFERENT function, by name", async () => {
  // Discard is the user saying "throw this away". It must not consult
  // merged-ness; the point is to delete work. Two verbs, so a call site cannot
  // mean one and get the other.
  const root = repoWithUnmergedBranch("discarded");
  const warnings = [];

  await deleteBranchForDiscard({ id: "user-apps", root }, "bos/testfixture-work", warnings);

  assert.throws(() => git(root, ["rev-parse", "--verify", "refs/heads/bos/testfixture-work"]));
});

test("a branch that is not there at all is not an error", async () => {
  const root = repoWithUnmergedBranch("absent");
  const warnings = [];
  const deleted = await deleteMergedBranch({ id: "user-apps", root }, "bos/testfixture-never", "main", warnings);
  assert.equal(deleted, false);
  assert.deepEqual(warnings, [], "nothing to delete is not a failure to delete");
});

test.after(() => env.cleanup?.());

// `merge-base --is-ancestor` exits 1 for "not merged" — the answer. Any OTHER
// failure (here: the base ref does not exist, exit 128) used to land in the
// same bare catch and be reported as "NOT merged", which keeps the branch (the
// safe direction) but tells the user the wrong thing.
test("when git cannot tell whether the branch is merged, the branch is kept and the warning says why", async () => {
  const root = repoWithUnmergedBranch("cannot-tell");
  const tip = git(root, ["rev-parse", "bos/testfixture-work"]);
  const warnings = [];

  const deleted = await deleteMergedBranch({ id: "user-apps", root }, "bos/testfixture-work", "no-such-base", warnings);

  assert.equal(deleted, false);
  assert.equal(git(root, ["rev-parse", "bos/testfixture-work"]), tip, "the branch survives");
  assert.match(warnings.join(" | "), /could not tell whether/);
  assert.doesNotMatch(warnings.join(" | "), /is NOT merged/, "it must not claim an answer it does not have");
});
