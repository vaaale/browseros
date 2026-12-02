// A coupled repo the branch never wrote to is NOT a merge — and must not push.
//
// Reproduction (production, 2026-10-16). `bos/spec-kit-clarify-grill` changed
// only BOS source (the spec-kit method pack). Being `bos-core`-scoped, it
// coupled user-specs, so `mountCoupled` created the branch there off prod's
// master — which was STALE: cc1a242, while browserosspecs' master was already
// at c04cb5d. The agent never wrote a spec, so the branch tip WAS master. The
// promote then logged
//
//   user-specs: merged bos/spec-kit-clarify-grill onto master
//
// (`git merge` had answered "Already up to date"), auto-pushed the stale
// master, and reported the rejection as a failure of the promote:
//
//   user-specs: auto-push to origin failed: push to origin/master rejected:
//   local and the remote have genuinely diverged …
//
// Nothing had been merged and nothing needed publishing. A branch whose tip is
// already contained in the base brought nothing; that is the same outcome as
// the branch not existing at all (`nothingToMerge`), and it pushes nothing.
//
//   node --test tests/supervisor/coupled-noop-merge.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSupervisorEnv, git, ensureMarketplace } from "./_data-helpers.mjs";

const env = makeSupervisorEnv("coupled-noop-");
const { mountCoupled, promoteCoupled } = await import("../../tools/supervisor/lib/coupled-repos.mjs");
const { initLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);

test("a coupled branch with nothing on it reports nothingToMerge and pushes nothing — even when its base is behind the remote", async () => {
  ensureMarketplace(env.dataDir);
  const root = join(env.dataDir, "user-marketplaces", "user-apps");
  const repo = { id: "user-apps", root, kind: "marketplace" };
  const base = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();

  // The shared remote, already AHEAD of this checkout: another clone pushed.
  const remote = mkdtempSync(join(tmpdir(), "coupled-noop-remote-"));
  git(remote, ["init", "-q", "--bare"]);
  git(root, ["remote", "add", "origin", remote]);
  git(root, ["push", "-q", "origin", base]);
  const other = mkdtempSync(join(tmpdir(), "coupled-noop-other-"));
  git(tmpdir(), ["clone", "-q", "-b", base, remote, other]);
  writeFileSync(join(other, "elsewhere.md"), "published by another clone\n");
  git(other, ["add", "-A"]);
  git(other, ["commit", "-q", "-m", "elsewhere"]);
  git(other, ["push", "-q", "origin", base]);
  const remoteTip = git(remote, ["rev-parse", base]);

  mkdirSync(join(env.dataDir, "config"), { recursive: true });
  writeFileSync(
    join(env.dataDir, "config", "git-remotes.json"),
    JSON.stringify([{ name: "origin", url: remote, autoPush: true, filesystem: "user-apps" }]),
  );

  // Coupled, mounted, never written — exactly what a source-only feature leaves.
  const branch = "bos/testfixture-source-only";
  const dst = join(env.clones, branch, "user-marketplaces", "user-apps");
  mkdirSync(join(env.clones, branch), { recursive: true });
  await mountCoupled(repo, dst, branch);
  const baseBefore = git(root, ["rev-parse", base]);

  const warnings = [];
  const result = await promoteCoupled(repo, branch, dst, warnings, () => {});

  assert.equal(result.merged, false, "nothing was merged, so the result must not say it was");
  assert.equal(result.nothingToMerge, true, "a branch that brought nothing is the nothing-to-merge outcome");
  assert.deepEqual(warnings, [], `a no-op must not produce promote warnings, got: ${warnings.join(" | ")}`);
  assert.equal(git(root, ["rev-parse", base]), baseBefore, "the base must not move");
  assert.equal(git(remote, ["rev-parse", base]), remoteTip, "nothing may be pushed");
  assert.equal(
    git(root, ["branch", "--list", branch]),
    "",
    "the empty branch is spent — leaving it behind is how stale coupled branches pile up",
  );
});

// The sync that runs before a coupled merge is fast-forward ONLY. A base that
// has its own commits AND is behind is a real divergence: it is a human's to
// reconcile, so the sync must leave the ref exactly where it was and say so in
// the promote's warnings — before the merge, not as an auto-push rejection
// after the code has landed.
test("syncCoupledBase leaves a genuinely diverged base untouched and warns", async () => {
  const { syncCoupledBase } = await import("../../tools/supervisor/lib/coupled-repos.mjs");
  const root = join(env.dataDir, "user-marketplaces", "user-apps");
  const repo = { id: "user-apps", root, kind: "marketplace" };
  const base = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  git(root, ["fetch", "-q", "origin"]);
  git(root, ["merge", "-q", "--ff-only", `origin/${base}`]); // start from the remote's tip

  // Local-only commit...
  writeFileSync(join(root, "local-only.md"), "only here\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "local only"]);
  // ...and a remote-only one.
  const remote = git(root, ["remote", "get-url", "origin"]);
  const other = mkdtempSync(join(tmpdir(), "coupled-diverged-other-"));
  git(tmpdir(), ["clone", "-q", "-b", base, remote, other]);
  writeFileSync(join(other, "remote-only.md"), "only there\n");
  git(other, ["add", "-A"]);
  git(other, ["commit", "-q", "-m", "remote only"]);
  git(other, ["push", "-q", "origin", base]);
  const before = git(root, ["rev-parse", base]);

  const warnings = [];
  const r = await syncCoupledBase(repo, warnings);

  assert.equal(r.status, "diverged");
  assert.equal(git(root, ["rev-parse", base]), before, "a diverged base must never be moved by the sync");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /diverged/);
});
