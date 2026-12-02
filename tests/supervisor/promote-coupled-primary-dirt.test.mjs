// The coupled pre-check cannot see an uncommitted live edit — so the conflict
// it exists to catch early arrived LATE, after the code promote.
//
// promote()'s coupled loop (promote.mjs:304) is explicit about its job:
//
//   "a conflict in ANY coupled repo must fail the promote before anything
//    irreversible happens."
//
// It pre-checks with `git merge-tree`, which reads the object store and
// nothing else. A coupled repo's canonical checkout, though, is live: an
// installed item is a symlink `data/system/<id>` → `data/user-apps/items/<id>`,
// so an agent or e2e run editing the installed item leaves uncommitted changes
// right where the merge will land. merge-tree never sees them, so the
// pre-check clears a merge that then cannot run at all ("Your local changes
// would be overwritten by merge") or, once those edits are committed, hits a
// conflict — on the far side of the point of no return, where the only
// remaining move is a warning in the promote dialog.
//
// That is how `bos/okf-auto-ingest-e2e` promoted its code and lost its
// user-apps half (see coupled-merge-dirty-primary.test.mjs for the rest).
//
// The fix is to commit the canonical checkout BEFORE the pre-check, so the
// pre-check tests the tree that will actually be merged.
//
//   node --test tests/supervisor/promote-coupled-primary-dirt.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSupervisorEnv, git, ensureMarketplace, setBranchScope } from "./_data-helpers.mjs";

// Every reconcile "succeeds" — the point being that promote must verify that
// claim against git rather than believe it (035 / the escalation contract).
const fakeBase = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/api/gitfs/reconcile") {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.method === "POST") return res.end(JSON.stringify({ jobId: "fake-job" }));
    return res.end(JSON.stringify({ phase: "done", outcome: { status: "success", method: "fake-merge" } }));
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: `unhandled: ${req.method} ${url.pathname}` }));
});
await new Promise((resolve) => fakeBase.listen(0, "127.0.0.1", resolve));
process.env.BOS_PORT_BASE = String(fakeBase.address().port);
process.env.BOS_PUSH_MODE = "manual";

const env = makeSupervisorEnv("promote-coupled-dirt-");
mkdirSync(join(env.repo, "node_modules"), { recursive: true });
writeFileSync(join(env.repo, "node_modules", ".keep"), "");

const { addWorktreeForBranch, provisionClone } = await import("../../tools/supervisor/lib/worktree.mjs");
const { mountCoupled } = await import("../../tools/supervisor/lib/coupled-repos.mjs");
const { promote } = await import("../../tools/supervisor/lib/promote.mjs");
const { state, previews } = await import("../../tools/supervisor/lib/state.mjs");
const { initLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);

state.baseBranch = env.baseBranch;

const ITEM = "items/okf-knowledge-base/services/lib/tools.js";

test("an uncommitted live edit that conflicts blocks the promote BEFORE the code lands", async () => {
  const branch = "bos/testfixture-primary-dirt";
  state.base = {
    role: "base",
    branch: state.baseBranch,
    reused: true,
    port: fakeBase.address().port,
    state: "ready",
    proc: null,
    commit: git(env.repo, ["rev-parse", "HEAD"]),
  };

  // A canonical user-apps with the item committed...
  ensureMarketplace(env.dataDir);
  setBranchScope(env.dataDir, branch, { kind: "marketplace-item", marketplaceId: "user-apps" });
  const appsRoot = join(env.dataDir, "user-marketplaces", "user-apps");
  mkdirSync(join(appsRoot, ITEM, ".."), { recursive: true });
  writeFileSync(join(appsRoot, ITEM), "the shipped version\n");
  git(appsRoot, ["add", "-A"]);
  git(appsRoot, ["commit", "-q", "-m", "item baseline"]);

  // ...a candidate whose user-apps half rewrites that line...
  git(env.repo, ["branch", branch]);
  const worktree = await addWorktreeForBranch(branch);
  writeFileSync(join(worktree, `feature-${branch.split("/").pop()}.txt`), "a real feature\n");
  git(worktree, ["add", "-A"]);
  git(worktree, ["commit", "-q", "-m", `BOS candidate (${branch})`]);
  const dataDir = join(env.clones, branch);
  await provisionClone(dataDir);
  const dst = join(dataDir, "user-marketplaces", "user-apps");
  await mountCoupled({ id: "user-apps", root: appsRoot, kind: "marketplace" }, dst, branch);
  writeFileSync(join(dst, ITEM), "the feature's version\n");
  git(dst, ["add", "-A"]);
  git(dst, ["commit", "-q", "-m", "feature edit"]);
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

  // ...and the running system editing the SAME line of the INSTALLED item,
  // uncommitted, in the canonical checkout.
  writeFileSync(join(appsRoot, ITEM), "edited live through data/system/<id>\n");

  const codeBefore = git(env.repo, ["rev-parse", state.baseBranch]);
  const appsBefore = git(appsRoot, ["rev-parse", "HEAD"]);

  await assert.rejects(
    () => promote(branch),
    /promote blocked/i,
    "the conflict must stop the promote while nothing irreversible has happened",
  );

  assert.equal(git(env.repo, ["rev-parse", state.baseBranch]), codeBefore, "the code half must NOT have been promoted");
  assert.equal(
    git(appsRoot, ["rev-parse", `refs/heads/${branch}`]),
    git(dst, ["rev-parse", "HEAD"]),
    "and the coupled branch must still hold the feature's work",
  );
  // The live edit is the user's work: committed by the pre-flight so the merge
  // can be checked honestly, never reset away.
  assert.notEqual(appsBefore, git(appsRoot, ["rev-parse", "HEAD"]), "the live edit must have been committed, not discarded");
  assert.match(git(appsRoot, ["show", "HEAD:" + ITEM]), /edited live through data\/system/);

  previews.delete(branch);
});

test.after(() => {
  fakeBase.close();
  env.cleanup?.();
});
