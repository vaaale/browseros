// Two implementations of one policy, diverging.
//
// "The live base checkout must be clean" is enforced in two places that share
// only `meaningfulDirtyLines`:
//
//   assertRepoIntegrity (worktree.mjs:526) — logs SAFETY GATE VIOLATED,
//     RESTORES (reset --hard + clean -fd), and reports what it cleaned.
//     Called at supervisor startup and before every build.
//   promote's pre-flight (promote.mjs:242) — hard-FAILS with a porcelain dump
//     and a manual to-do list.
//
// So promote refused over an untracked file that the build one step later would
// have cleaned on its own. That is what happened: an agent debugging an item's
// e2e left `okf-item-pw.config.ts` in /app at 23:14; the user hit "promote"
// hours later and got "base checkout has uncommitted changes" naming a file
// nobody remembered creating.
//
// Nothing legitimate lives in the base checkout — that is what worktrees are
// for, and the restore behaviour at startup/build already encodes that. Promote
// should go through the SAME gate: clean it, say what was cleaned, continue.
// The warning is the point; silently discarding would be the workaround.
//
//   node --test tests/supervisor/promote-base-dirt.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSupervisorEnv, git, ensureMarketplace, specReviewFixture } from "./_data-helpers.mjs";

const fakeBase = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/api/specs/reconcile") return specReviewFixture(req, res, env);
  if (url.pathname === "/api/gitfs/reconcile") {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.method === "POST") return res.end(JSON.stringify({ jobId: "fake-job" }));
    return res.end(JSON.stringify({ phase: "done", outcome: { status: "success", method: "fake-merge-squash" } }));
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: `unhandled: ${req.method} ${url.pathname}` }));
});
await new Promise((resolve) => fakeBase.listen(0, "127.0.0.1", resolve));
process.env.BOS_PORT_BASE = String(fakeBase.address().port);
process.env.BOS_PUSH_MODE = "manual";

const env = makeSupervisorEnv("promote-base-dirt-");
mkdirSync(join(env.repo, "node_modules"), { recursive: true });
writeFileSync(join(env.repo, "node_modules", ".keep"), "");

const { addWorktreeForBranch, provisionClone } = await import("../../tools/supervisor/lib/worktree.mjs");
const { mountCoupled } = await import("../../tools/supervisor/lib/coupled-repos.mjs");
const { promote } = await import("../../tools/supervisor/lib/promote.mjs");
const { state, previews } = await import("../../tools/supervisor/lib/state.mjs");
const { initLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);

state.baseBranch = env.baseBranch;

async function makeCandidate(branch) {
  git(env.repo, ["branch", branch]);
  const worktree = await addWorktreeForBranch(branch);
  // Distinct per branch: the first test's promote merges its file into base,
  // so an identical second candidate would have nothing to commit.
  writeFileSync(join(worktree, `feature-${branch.split("/").pop()}.txt`), `a real feature for ${branch}\n`);
  git(worktree, ["add", "-A"]);
  git(worktree, ["commit", "-q", "-m", `BOS candidate (${branch})`]);

  const dataDir = join(env.clones, branch);
  await provisionClone(dataDir);
  ensureMarketplace(env.dataDir);
  await mountCoupled(
    { id: "user-apps", root: join(env.dataDir, "user-marketplaces", "user-apps"), kind: "marketplace" },
    join(dataDir, "user-marketplaces", "user-apps"),
    branch,
  );
  const commit = git(worktree, ["rev-parse", "HEAD"]);
  previews.set(branch, { role: "preview", branch, worktree, dataDir, port: 0, state: "ready", proc: null, commit });
  return { worktree, dataDir };
}

function resetBaseToReused() {
  state.base = {
    role: "base",
    branch: state.baseBranch,
    reused: true,
    port: fakeBase.address().port,
    state: "ready",
    proc: null,
    commit: git(env.repo, ["rev-parse", "HEAD"]),
  };
}

test("an agent's leftover file in the base checkout is cleaned and REPORTED, not a wall", async () => {
  resetBaseToReused();
  const branch = "bos/testfixture-base-dirt";
  await makeCandidate(branch);

  // Exactly the production shape: an untracked scratch config at the repo root,
  // written by a `run_command` that did `cd /app`.
  const stray = join(env.repo, "okf-item-pw.config.ts");
  writeFileSync(stray, "// scratch config an agent wrote while debugging\n");

  const result = await promote(branch);

  assert.equal(existsSync(stray), false, "the stray file must be cleaned, like it is at startup and before every build");
  const warnings = (result?.warnings ?? []).join(" | ");
  assert.match(
    warnings,
    /okf-item-pw\.config\.ts/,
    "and the promote must SAY what it cleaned — silently discarding it is the workaround, not the fix",
  );
  // `tagStamp` has one-second resolution, so a second promote inside the same
  // second collides on the release tag. Drop this one rather than sleeping.
  if (result?.tag) git(env.repo, ["tag", "-d", result.tag]);
  previews.delete(branch);
});

test("a clean base checkout promotes with no safety-gate warning at all", async () => {
  resetBaseToReused();
  const branch = "bos/testfixture-base-clean";
  await makeCandidate(branch);

  const result = await promote(branch);

  const warnings = (result?.warnings ?? []).join(" | ");
  assert.doesNotMatch(warnings, /safety gate|cleaned/i, "a warning that fires on every promote is one nobody reads");
  if (result?.tag) git(env.repo, ["tag", "-d", result.tag]);
  previews.delete(branch);
});

test.after(() => {
  fakeBase.close();
  env.cleanup?.();
});
