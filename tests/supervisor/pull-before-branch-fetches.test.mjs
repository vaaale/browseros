// CONTRACT CHANGE. This used to assert that cutting a new branch FAST-FORWARDS
// the base checkout from the remote. That was the defect:
//
//   await git(["merge", "--ff-only", `${remote.name}/${state.baseBranch}`]);
//
// ran in REPO — the checkout base's running server was BUILT from. Under a
// production base (`next start`) nothing rebuilt it, so base went on serving
// the old build while git said otherwise; and the new branch was cut from
// `state.base.commit` regardless, so the merge did nothing for the branch it
// was run for. The checkout base serves only moves through a redeploy
// (base.mjs's redeployBase).
//
// What survives is the intent: a new branch starts from the remote's tip.
//   node --test tests/supervisor/pull-before-branch-fetches.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSupervisorEnv, git } from "./_data-helpers.mjs";

const env = makeSupervisorEnv("pull-before-branch-");
mkdirSync(join(env.repo, "node_modules"), { recursive: true });
writeFileSync(join(env.repo, "node_modules", ".keep"), "");

const { beginPreview, pullBaseBeforeNewBranch } = await import("../../tools/supervisor/lib/preview.mjs");
const { state, previews } = await import("../../tools/supervisor/lib/state.mjs");
const { initLogStore, getLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);
await getLogStore()._ready;
state.baseBranch = env.baseBranch;

let upstreamCommits = 0;
/** A remote that has gained a commit base's checkout has not seen — a file of
 *  its own each time, so one test's merge cannot empty the next one's commit. */
function remoteAhead() {
  const file = `upstream-${++upstreamCommits}.md`;
  const bare = mkdtempSync(join(tmpdir(), "pull-before-branch-remote-"));
  git(bare, ["init", "-q", "--bare", "-b", env.baseBranch]);
  git(env.repo, ["remote", "add", "origin", bare]);
  git(env.repo, ["push", "-q", "origin", env.baseBranch]);
  const other = mkdtempSync(join(tmpdir(), "pull-before-branch-other-"));
  git(tmpdir(), ["clone", "-q", bare, other]);
  writeFileSync(join(other, file), "new upstream commit\n");
  git(other, ["add", "-A"]);
  git(other, ["commit", "-q", "-m", "upstream change"]);
  git(other, ["push", "-q", "origin", env.baseBranch]);
  mkdirSync(join(env.dataDir, "config"), { recursive: true });
  writeFileSync(join(env.dataDir, "config", "git-remotes.json"), JSON.stringify([{ name: "origin", url: bare }]));
  const tip = git(other, ["rev-parse", "HEAD"]);
  return {
    tip,
    file,
    cleanup: () => {
      git(env.repo, ["remote", "remove", "origin"]);
      rmSync(join(env.dataDir, "config", "git-remotes.json"), { force: true });
      rmSync(bare, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    },
  };
}

test("a new branch starts at the remote's tip, and base's checkout stays at the commit base was built from", async () => {
  const builtFrom = git(env.repo, ["rev-parse", "HEAD"]);
  state.base = { role: "base", branch: env.baseBranch, worktree: env.repo, dataDir: env.dataDir, port: 0, state: "ready", proc: null, commit: builtFrom };
  const remote = remoteAhead();
  const branch = "bos/testfixture-pull-before-branch";
  try {
    await beginPreview(branch);

    assert.equal(git(env.repo, ["rev-parse", branch]), remote.tip, "the branch starts from what the remote has");
    assert.equal(git(env.repo, ["rev-parse", "HEAD"]), builtFrom, "base's checkout must not move under the running base");
    assert.equal(existsSync(join(env.repo, remote.file)), false);
  } finally {
    previews.delete(branch);
    state.base = null;
    remote.cleanup();
  }
});

test("a base AHEAD of the remote (a promote not yet pushed) is not thrown away: the branch starts at base", async () => {
  const remote = remoteAhead();
  try {
    // Base has the upstream commit and one of its own on top.
    git(env.repo, ["fetch", "-q", "origin"]);
    git(env.repo, ["merge", "-q", "--ff-only", `origin/${env.baseBranch}`]);
    writeFileSync(join(env.repo, "promoted.md"), "promoted, not yet pushed\n");
    git(env.repo, ["add", "-A"]);
    git(env.repo, ["commit", "-q", "-m", "a promote"]);
    const builtFrom = git(env.repo, ["rev-parse", "HEAD"]);
    state.base = { role: "base", branch: env.baseBranch, worktree: env.repo, dataDir: env.dataDir, port: 0, state: "ready", proc: null, commit: builtFrom };

    assert.deepEqual(await pullBaseBeforeNewBranch(), { from: builtFrom, warning: null });
    assert.equal(git(env.repo, ["rev-parse", "HEAD"]), builtFrom);
  } finally {
    state.base = null;
    remote.cleanup();
  }
});

test("a base that has DIVERGED from the remote starts the branch at base, and says why", async () => {
  const remote = remoteAhead();
  try {
    writeFileSync(join(env.repo, "local-only.md"), "only here\n");
    git(env.repo, ["add", "-A"]);
    git(env.repo, ["commit", "-q", "-m", "local only"]);
    const builtFrom = git(env.repo, ["rev-parse", "HEAD"]);
    state.base = { role: "base", branch: env.baseBranch, worktree: env.repo, dataDir: env.dataDir, port: 0, state: "ready", proc: null, commit: builtFrom };

    const { from, warning } = await pullBaseBeforeNewBranch();
    assert.equal(from, builtFrom);
    assert.match(warning, /diverged/);
    assert.equal(git(env.repo, ["rev-parse", "HEAD"]), builtFrom);
  } finally {
    state.base = null;
    remote.cleanup();
  }
});

test.after(() => env.cleanup());
