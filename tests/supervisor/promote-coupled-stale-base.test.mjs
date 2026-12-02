// A coupled repo whose base is BEHIND its remote is brought up to date before
// the promote merges into it — or the merged work can never be published.
//
// The code base already gets this: promote() syncs `claude` with origin
// before merging the feature ("syncing base (claude) with origin before
// merging …", promote.mjs). The coupled repos never did. Production,
// 2026-10-16: prod's user-specs `master` sat at cc1a242 while browserosspecs
// had moved to c04cb5d, because another clone of the SAME repository (the
// system store shares it) pushed there. That promote happened to bring
// nothing to user-specs, so it only produced a false "diverged" error. Had the
// feature carried a spec, the merge would have landed on the stale master,
// creating a REAL divergence: auto-push rejected, the spec stuck on prod, and
// the next pull a conflict of BOS's own making.
//
// The sync is fast-forward ONLY, from the same autoPush remote the push that
// follows targets. It never rebases or merges a remote into a base on its own.
//
//   node --test tests/supervisor/promote-coupled-stale-base.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSupervisorEnv, git, ensureMarketplace, setBranchScope, specReviewFixture } from "./_data-helpers.mjs";

// The code half's reconcile runs through base's API; it is not under test here.
const fakeBase = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/api/specs/reconcile") {
    return specReviewFixture(req, res, env, { coupled: { "user-apps": join(env.dataDir, "user-marketplaces", "user-apps") } });
  }
  if (url.pathname === "/api/gitfs/reconcile") {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { repoKind, repoPath, sourceRef } = JSON.parse(Buffer.concat(chunks).toString());
      if (repoKind === "marketplace") git(repoPath, ["merge", "--no-edit", sourceRef]);
      return res.end(JSON.stringify({ jobId: "fake-job" }));
    }
    return res.end(JSON.stringify({ phase: "done", outcome: { status: "success", method: "fake-merge" } }));
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: `unhandled: ${req.method} ${url.pathname}` }));
});
await new Promise((resolve) => fakeBase.listen(0, "127.0.0.1", resolve));
process.env.BOS_PORT_BASE = String(fakeBase.address().port);
process.env.BOS_PUSH_MODE = "manual";

const env = makeSupervisorEnv("promote-stale-coupled-");
mkdirSync(join(env.repo, "node_modules"), { recursive: true });
writeFileSync(join(env.repo, "node_modules", ".keep"), "");

const { addWorktreeForBranch, provisionClone } = await import("../../tools/supervisor/lib/worktree.mjs");
const { mountCoupled } = await import("../../tools/supervisor/lib/coupled-repos.mjs");
const { promote } = await import("../../tools/supervisor/lib/promote.mjs");
const { state, previews } = await import("../../tools/supervisor/lib/state.mjs");
const { initLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);

state.baseBranch = env.baseBranch;

test("a coupled base behind its autoPush remote is fast-forwarded first, so the merged work is pushed", async () => {
  const branch = "bos/testfixture-stale-coupled";
  state.base = {
    role: "base",
    branch: state.baseBranch,
    reused: true,
    port: fakeBase.address().port,
    state: "ready",
    proc: null,
    commit: git(env.repo, ["rev-parse", "HEAD"]),
  };

  // Canonical user-apps, published to its remote...
  ensureMarketplace(env.dataDir);
  setBranchScope(env.dataDir, branch, { kind: "marketplace-item", marketplaceId: "user-apps" });
  const appsRoot = join(env.dataDir, "user-marketplaces", "user-apps");
  const base = git(appsRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const remote = mkdtempSync(join(tmpdir(), "promote-stale-remote-"));
  git(remote, ["init", "-q", "--bare"]);
  git(appsRoot, ["remote", "add", "origin", remote]);
  git(appsRoot, ["push", "-q", "origin", base]);
  mkdirSync(join(env.dataDir, "config"), { recursive: true });
  writeFileSync(
    join(env.dataDir, "config", "git-remotes.json"),
    JSON.stringify([{ name: "origin", url: remote, autoPush: true, filesystem: "user-apps" }]),
  );

  // ...a candidate that carries real user-apps work...
  git(env.repo, ["branch", branch]);
  const worktree = await addWorktreeForBranch(branch);
  writeFileSync(join(worktree, "feature.txt"), "the code half\n");
  git(worktree, ["add", "-A"]);
  git(worktree, ["commit", "-q", "-m", `BOS candidate (${branch})`]);
  const dataDir = join(env.clones, branch);
  await provisionClone(dataDir);
  const dst = join(dataDir, "user-marketplaces", "user-apps");
  await mountCoupled({ id: "user-apps", root: appsRoot, kind: "marketplace" }, dst, branch);
  writeFileSync(join(dst, "feature-spec.md"), "the feature's spec\n");
  git(dst, ["add", "-A"]);
  git(dst, ["commit", "-q", "-m", "feature spec"]);
  const featureCommit = git(dst, ["rev-parse", "HEAD"]);
  previews.set(branch, {
    role: "preview",
    branch,
    worktree,
    dataDir,
    port: 0,
    state: "ready",
    proc: null,
    commit: git(worktree, ["rev-parse", "HEAD"]),
  });

  // ...while ANOTHER clone of the same remote moved its base on.
  const other = mkdtempSync(join(tmpdir(), "promote-stale-other-"));
  git(tmpdir(), ["clone", "-q", "-b", base, remote, other]);
  writeFileSync(join(other, "elsewhere.md"), "published by another clone\n");
  git(other, ["add", "-A"]);
  git(other, ["commit", "-q", "-m", "elsewhere"]);
  git(other, ["push", "-q", "origin", base]);
  const elsewhereCommit = git(other, ["rev-parse", "HEAD"]);

  const result = await promote(branch);

  const coupled = (result.coupled ?? []).find((c) => c.id === "user-apps");
  assert.equal(coupled?.merged, true, "the feature's user-apps work must merge");
  const pushFailures = (result.warnings ?? []).filter((w) => /auto-push/i.test(w));
  assert.deepEqual(pushFailures, [], `the merged base must push cleanly, got: ${pushFailures.join(" | ")}`);
  const remoteTip = git(remote, ["rev-parse", base]);
  git(remote, ["merge-base", "--is-ancestor", featureCommit, remoteTip]);
  git(remote, ["merge-base", "--is-ancestor", elsewhereCommit, remoteTip]);

  previews.delete(branch);
});

test.after(() => {
  fakeBase.close();
  env.cleanup?.();
});
