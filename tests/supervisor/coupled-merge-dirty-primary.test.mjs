// "Promoted …, but with issues: user-apps: abort failed merge failed: … There
// is no merge to abort (MERGE_HEAD missing)" — and the work was GONE.
//
// Real promote, `bos/okf-auto-ingest-e2e`, 2026-10-10:
//
//   20:39  promoted bos/okf-auto-ingest-e2e → base (tag bos/v2026-10-10-20_39_23)
//   20:40  user-apps: merge of bos/okf-auto-ingest-e2e conflicted after code promote — escalating
//   20:40  user-apps: merged bos/okf-auto-ingest-e2e onto main via conflict resolution   (132 ms later)
//
// Nothing merged. canonical user-apps' reflog ended at an earlier promote; the
// branch tip `473a6cf` — four commits of item work — survived only as a
// dangling object.
//
// There was no conflict. The PRIMARY user-apps checkout was DIRTY: an item is
// installed by symlinking `data/system/<id>` → `data/user-apps/items/<id>`, so
// an agent or e2e run editing the installed item edits the canonical checkout
// in place. Five of those files were also changed on the branch, so
// `git merge` refused before starting:
//
//   error: Your local changes to the following files would be overwritten by merge
//
// A refused merge leaves no MERGE_HEAD — hence the `merge --abort` failure the
// user saw, which is the only part of this that ever reached them. Three
// defects stacked:
//
//   1. nothing commits the dirty canonical checkout, so the merge cannot run;
//   2. the catch runs `merge --abort` unconditionally, producing a confusing
//      warning about a merge that never started — and dropping `e`, the real
//      error, entirely;
//   3. `resolveCoupledConflicts` answers `{ ok: true }` when the pre-check
//      finds NO conflict — true, there is none — and `promoteCoupled` reads
//      that as "resolved", logs "merged … via conflict resolution" and runs
//      `git branch -D` on the only copy of the work.
//
// (3) is the same destroy-on-an-unverified-claim bug as
// `coupled-escalation-not-merged.test.mjs`, through the other door: that one
// trusted a status string, this one trusts "no conflict" after a merge that
// demonstrably did not happen. The rule is identical — the branch dies only
// once git says the merge landed.
//
//   node --test tests/supervisor/coupled-merge-dirty-primary.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeSupervisorEnv, git, ensureMarketplace } from "./_data-helpers.mjs";

const env = makeSupervisorEnv("coupled-dirty-primary-");
const { mountCoupled, promoteCoupled, _setReconcileForTests } = await import(
  "../../tools/supervisor/lib/coupled-repos.mjs"
);
const { initLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);

const item = (branch) => `items/okf-knowledge-base-${branch.split("/").pop()}/services/lib/tools.js`;
const junk = (branch) => `items/okf-knowledge-base-${branch.split("/").pop()}/.test-results/trace.zip`;
const LINES = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);

/** user-apps with `branch` changing the TOP of a file, and the canonical
 *  checkout holding an uncommitted change to the BOTTOM of the same file —
 *  the live-item-edited-in-place shape. Separate hunks, so the merge itself
 *  is clean once the dirt is dealt with: the only obstacle is the dirt. */
async function makeDirtyPrimary(branch) {
  ensureMarketplace(env.dataDir);
  const ITEM = item(branch);
  const root = join(env.dataDir, "user-marketplaces", "user-apps");
  mkdirSync(join(root, ITEM, ".."), { recursive: true });
  writeFileSync(join(root, ITEM), LINES.join("\n") + "\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "item baseline"]);

  const dst = join(env.clones, branch, "user-marketplaces", "user-apps");
  mkdirSync(join(env.clones, branch), { recursive: true });
  await mountCoupled({ id: "user-apps", root, kind: "marketplace" }, dst, branch);
  writeFileSync(join(dst, ITEM), [...LINES.slice(0, 1).map(() => "the feature's change"), ...LINES.slice(1)].join("\n") + "\n");
  git(dst, ["add", "-A"]);
  git(dst, ["commit", "-q", "-m", "feature edit"]);

  // ...and the running system, meanwhile, edits the INSTALLED item in place.
  writeFileSync(join(root, ITEM), [...LINES.slice(0, 11), "edited live through data/system/<id>"].join("\n") + "\n");
  // ...and a test run drops build/report output beside it, untracked.
  const JUNK = junk(branch);
  mkdirSync(join(root, JUNK, ".."), { recursive: true });
  writeFileSync(join(root, JUNK), "a 40MB playwright trace, in spirit\n");

  const base = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  return { repo: { id: "user-apps", root, kind: "marketplace" }, root, dst, base, ITEM, JUNK };
}

test("a dirty canonical checkout does not stop the merge — and never costs the branch", async () => {
  const branch = "bos/testfixture-dirty-primary";
  const { repo, root, dst, base, ITEM, JUNK } = await makeDirtyPrimary(branch);
  const branchTip = git(root, ["rev-parse", branch]);

  _setReconcileForTests(async () => {
    throw new Error("the pipeline must not be reached: there is no conflict here, only uncommitted dirt");
  });

  const warnings = [];
  const result = await promoteCoupled(repo, branch, dst, warnings, () => {});

  assert.deepEqual(
    { id: result?.id, merged: result?.merged, target: result?.target },
    { id: "user-apps", merged: true, target: base },
    "the caller must be TOLD this repo merged, not left to infer it from an empty warnings array",
  );
  // The build/report output is not content. Committing it would push a trace
  // (or, in the fpsoffice store, a .wasm and a .glb) to the user's remote.
  assert.equal(git(root, ["ls-files", JUNK]), "", "untracked build output must NOT be swept into the commit");
  assert.match(
    warnings.join(" | ") + (result.untracked ?? []).join(" "),
    /\.test-results/,
    "but its existence must be reported — it can block a later merge and nobody knows it is there",
  );
  assert.equal(
    git(root, ["merge-base", "--is-ancestor", branchTip, base]) || "merged",
    "merged",
    `the feature must actually be merged into ${base} — warnings: ${warnings.join(" | ")}`,
  );
  // The live edit is the user's work too: committed, not discarded.
  assert.match(
    git(root, ["show", `${base}:${ITEM}`]),
    /edited live through data\/system/,
    "the uncommitted live edit must be preserved, not reset away",
  );
  assert.match(git(root, ["show", `${base}:${ITEM}`]), /the feature's change/, "and the branch's change must be there too");
  assert.doesNotMatch(
    warnings.join(" | "),
    /no merge to abort/i,
    "no merge ever started, so nothing may report a failed `merge --abort`",
  );
});

test("a merge that fails for a reason that is NOT a conflict keeps the branch and reports the real error", async () => {
  const branch = "bos/testfixture-dirty-wedged";
  const { repo, root, dst, base } = await makeDirtyPrimary(branch);
  const branchTip = git(root, ["rev-parse", branch]);
  const baseBefore = git(root, ["rev-parse", base]);

  // Wedge the merge in a way no amount of committing can clear, so the catch
  // path runs with a genuinely unmerged branch — exactly the state the real
  // promote was in when it deleted one.
  writeFileSync(join(root, ".git", "index.lock"), "");
  _setReconcileForTests(async () => ({ status: "success", method: "pipeline-claims-success" }));

  const warnings = [];
  let result;
  try {
    result = await promoteCoupled(repo, branch, dst, warnings, () => {});
  } finally {
    rmSync(join(root, ".git", "index.lock"), { force: true });
  }

  // The 053 design review already named this weakness in promoteCoupled:
  // "it returns void and reports through a warnings[] array, so a caller
  // cannot tell 'merged' from 'there was nothing to merge'" (workspace.mjs).
  // A caller that cannot tell cannot report it, and the dialog said
  // "Promoted" over a repo that had not merged a thing.
  assert.equal(result?.merged, false, "the caller must be able to SEE that this repo did not merge");
  assert.equal(result?.id, "user-apps");
  assert.match(result?.reason ?? "", /index\.lock/i, "and read why, without parsing a warnings string");
  assert.notEqual(result?.nothingToMerge, true, "this is a FAILURE, not an empty merge");

  assert.equal(
    git(root, ["rev-parse", "--verify", `refs/heads/${branch}`]),
    branchTip,
    "the branch is the only copy of the work — it survives a merge that did not land",
  );
  assert.equal(git(root, ["rev-parse", base]), baseBefore, "and base must not have moved");
  assert.ok(
    warnings.some((w) => /merge of .* FAILED/i.test(w) && /index\.lock/i.test(w)),
    `the promote must report WHY the merge failed, not just that it did — warnings: ${warnings.join(" | ")}`,
  );
  assert.doesNotMatch(warnings.join(" | "), /no merge to abort/i, "and not a word about aborting a merge that never started");
});

test("a repo this branch never touched reports 'nothing to merge', which is not a failure", async () => {
  // Most promotes couple repos the branch never wrote to. If those came back
  // indistinguishable from a failure, the UI would cry wolf on every promote —
  // and a warning that fires every time is one nobody reads.
  const branch = "bos/testfixture-untouched-repo";
  const { repo, dst } = await makeDirtyPrimary("bos/testfixture-other-branch");

  const warnings = [];
  const result = await promoteCoupled(repo, branch, dst, warnings, () => {});

  assert.equal(result?.merged, false);
  assert.equal(result?.nothingToMerge, true, "no such branch here — there was nothing to merge, and nothing went wrong");
  assert.deepEqual(warnings, [], "and nothing to warn about");
});

test.after(() => {
  _setReconcileForTests(null);
  env.cleanup?.();
});
