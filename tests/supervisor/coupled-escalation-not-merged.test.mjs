// An ESCALATION is not a MERGE — and promote deleted the branch as if it were.
//
// This destroyed a real feature. `bos/okf-kb-redesign` (an item redesign: new
// service, new app, five spec artifacts) promoted on 2026-10-09. The code half
// landed; one second later:
//
//   23:37:40  user-apps: merge of bos/okf-kb-redesign conflicted after code promote — escalating
//   23:37:41  user-apps: merged bos/okf-kb-redesign onto main via conflict resolution
//
// Nothing was merged. Canonical user-apps' reflog had not moved since Oct 5 and
// no resolution session was ever created. What happened is
// `resolveCoupledConflicts`:
//
//   if (outcome.status === "success" || outcome.status === "escalated") {
//     return { ok: true, ... };
//   }
//
// `escalated` means "handed to the conflict-resolution agent", NOT "landed".
// `promoteCoupled` then logged "merged … via conflict resolution", ran
// `git branch -D <branch>`, and pushed. The branch — the only copy of the work —
// was deleted on the strength of a status string. It was recoverable only
// because the commit was still dangling in the object store.
//
// The sibling CODE path never had this bug: `requireReconciled`
// (reconcile-client.mjs:110) treats `escalated` as unverified and checks the
// repo before accepting it. The coupled path simply skipped that step.
//
// The rule: the source branch is destroyed only when the merge has demonstrably
// landed — verified against git, not against a status field.
//
//   node --test tests/supervisor/coupled-escalation-not-merged.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSupervisorEnv, git, ensureMarketplace } from "./_data-helpers.mjs";

const env = makeSupervisorEnv("coupled-escalation-");
const { mountCoupled, promoteCoupled, _setReconcileForTests } = await import(
  "../../tools/supervisor/lib/coupled-repos.mjs"
);
const { initLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);

/** A coupled user-apps repo with `main` and a feature branch that CONFLICTS
 *  with it on the same file — the shape the real promote hit. */
async function makeConflictingBranch(branch) {
  ensureMarketplace(env.dataDir);
  const root = join(env.dataDir, "user-marketplaces", "user-apps");
  // Diverge main...
  const f = `conflict-${branch.split("/").pop()}.txt`;
  writeFileSync(join(root, f), "main's version\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "main edit"]);
  // ...and the branch, on the same file, from an earlier point.
  git(root, ["branch", branch, "HEAD~1"]);
  const dst = join(env.clones, branch, "user-marketplaces", "user-apps");
  mkdirSync(join(env.clones, branch), { recursive: true });
  await mountCoupled({ id: "user-apps", root, kind: "marketplace" }, dst, branch);
  writeFileSync(join(dst, f), "the feature's version\n");
  git(dst, ["add", "-A"]);
  git(dst, ["commit", "-q", "-m", "feature edit"]);
  const base = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  return { root, dst, base };
}

test("an 'escalated' reconcile does NOT delete the branch and does NOT claim a merge", async () => {
  const branch = "bos/testfixture-escalated";
  const { root, dst, base } = await makeConflictingBranch(branch);
  const tipBefore = git(root, ["rev-parse", branch]);
  const baseBefore = git(root, ["rev-parse", base]);

  // The pipeline escalates to the conflict-resolution agent and returns — which
  // is all the real run did, in one second, resolving nothing.
  _setReconcileForTests(async () => ({ status: "escalated", devopsConversationId: "c-devops-1", sessionId: "s-1" }));

  const warnings = [];
  await promoteCoupled({ id: "user-apps", root, kind: "marketplace" }, branch, dst, warnings, () => {});

  // THE assertion. The branch is the only copy of the work.
  assert.equal(
    git(root, ["rev-parse", "--verify", `refs/heads/${branch}`]).trim(),
    tipBefore.trim(),
    "the source branch must still exist — an escalation resolved nothing, so there is nothing to clean up",
  );
  assert.equal(git(root, ["rev-parse", base]), baseBefore, "and base must not have moved");
  assert.match(
    warnings.join(" | "),
    /user-apps/i,
    "and the promote must report that this repo did NOT merge, rather than logging success",
  );
});

test("a genuinely landed resolution still deletes the branch and advances base", async () => {
  const branch = "bos/testfixture-resolved";
  const { root, dst } = await makeConflictingBranch(branch);

  // A real resolution ends with the branch merged into base. Simulate the
  // agent having actually done it, then report success.
  _setReconcileForTests(async () => {
    git(root, ["-c", "user.name=t", "-c", "user.email=t@t", "merge", "--no-edit", "-X", "theirs", branch]);
    return { status: "success", method: "agent-merge" };
  });

  const warnings = [];
  await promoteCoupled({ id: "user-apps", root, kind: "marketplace" }, branch, dst, warnings, () => {});

  assert.throws(
    () => git(root, ["rev-parse", "--verify", `refs/heads/${branch}`]),
    "a branch that really did merge is cleaned up as before",
  );
});

test.after(() => {
  _setReconcileForTests(null);
  env.cleanup?.();
});
