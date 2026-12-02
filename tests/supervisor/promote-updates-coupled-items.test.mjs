// A promote that merges item work into canonical user-apps leaves base running
// the OLD item code.
//
// An installed item is a link into user-apps, so a promote of a branch scoped
// to a marketplace item lands that item's new code by merging user-apps — in
// the Supervisor, a separate process, AFTER deployToBase has already restarted
// (or, for a reused base, never restarted) base:
//
//   // tools/supervisor/lib/promote.mjs
//   const deploy = await deployToBase(mode, newCommit, cand.branch, warnings); // base restarts here
//   …
//   for (const repo of repos) {
//     coupledResults.push(await promoteCoupled(repo, cand.branch, …));          // user-apps moves here
//   }
//
// Base loaded the item's plugins at its boot, from the user-apps that was there
// then, and nothing told it the checkout moved: the item's app — served from
// disk — was new, its plugin — in memory — was old, exactly the "No handler"
// a Pull of user-apps produced (tests/apps/repository-pull-updates-items.test.ts).
// Inside base, every move of such a repository goes through the item update
// (src/system/items/update.ts); a move made by the Supervisor is announced to
// it — POST /api/items/update { filesystem, from } — once the coupled repos
// have landed, and what base could not load comes back as a warning.
//
//   node --test tests/supervisor/promote-updates-coupled-items.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSupervisorEnv, git, ensureMarketplace, setBranchScope, specReviewFixture } from "./_data-helpers.mjs";

/** What base was asked to update, and what it answers. */
const asked = [];
let answer = { ok: true, reloaded: ["roleplay"], reloadFailures: [], assets: [] };

const fakeBase = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/api/specs/reconcile") return specReviewFixture(req, res, env, { coupled: reviewRoots });
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (url.pathname === "/api/gitfs/reconcile") {
      if (req.method === "POST") return res.end(JSON.stringify({ jobId: "fake-job" }));
      return res.end(JSON.stringify({ phase: "done", outcome: { status: "success", method: "fake-merge" } }));
    }
    if (url.pathname === "/api/items/update" && req.method === "POST") {
      asked.push(JSON.parse(raw));
      return res.end(JSON.stringify(answer));
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: `unhandled: ${req.method} ${url.pathname}` }));
  });
});
await new Promise((resolve) => fakeBase.listen(0, "127.0.0.1", resolve));
process.env.BOS_PORT_BASE = String(fakeBase.address().port);
process.env.BOS_PUSH_MODE = "manual";

const env = makeSupervisorEnv("promote-coupled-items-");
let reviewRoots;
mkdirSync(join(env.repo, "node_modules"), { recursive: true });
writeFileSync(join(env.repo, "node_modules", ".keep"), "");

const { addWorktreeForBranch, provisionClone } = await import("../../tools/supervisor/lib/worktree.mjs");
const { mountCoupled } = await import("../../tools/supervisor/lib/coupled-repos.mjs");
const { promote } = await import("../../tools/supervisor/lib/promote.mjs");
const { state, previews } = await import("../../tools/supervisor/lib/state.mjs");
const { initLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);

state.baseBranch = env.baseBranch;
const appsRoot = join(env.dataDir, "user-marketplaces", "user-apps");

/** A ready preview of `branch` whose user-apps half changes `file`. */
async function candidate(branch, file) {
  state.base = {
    role: "base",
    branch: state.baseBranch,
    reused: true,
    port: fakeBase.address().port,
    state: "ready",
    proc: null,
    commit: git(env.repo, ["rev-parse", "HEAD"]),
  };
  ensureMarketplace(env.dataDir);
  reviewRoots = { "user-apps": appsRoot };
  setBranchScope(env.dataDir, branch, { kind: "marketplace-item", marketplaceId: "user-apps" });
  git(env.repo, ["branch", branch]);
  const worktree = await addWorktreeForBranch(branch);
  writeFileSync(join(worktree, `${branch.split("/").pop()}.txt`), "the code half\n");
  git(worktree, ["add", "-A"]);
  git(worktree, ["commit", "-q", "-m", `BOS candidate (${branch})`]);
  const dataDir = join(env.clones, branch);
  await provisionClone(dataDir);
  const dst = join(dataDir, "user-marketplaces", "user-apps");
  await mountCoupled({ id: "user-apps", root: appsRoot, kind: "marketplace" }, dst, branch);
  if (file) {
    mkdirSync(join(dst, file, ".."), { recursive: true });
    writeFileSync(join(dst, file), `${branch}\n`);
    git(dst, ["add", "-A"]);
    git(dst, ["commit", "-q", "-m", "item 0.4.0"]);
  }
  previews.set(branch, { role: "preview", branch, worktree, dataDir, port: 0, state: "ready", proc: null, commit: git(worktree, ["rev-parse", "HEAD"]) });
}

/** A promote tags base `bos/v<stamp>`, to the second. Three promotes in one
 *  file run within a second of each other, so each test takes its tag back. */
function dropPromoteTags() {
  for (const tag of git(env.repo, ["tag", "--list", "bos/v*"]).split("\n").filter(Boolean)) git(env.repo, ["tag", "-d", tag]);
}
test.afterEach(dropPromoteTags);

test("a promote that moved user-apps asks base to update the items it hosts, from where user-apps was", async () => {
  const branch = "bos/testfixture-items-moved";
  await candidate(branch, "items/roleplay/plugin/index.js");
  asked.length = 0;
  const before = git(appsRoot, ["rev-parse", "HEAD"]);

  const result = await promote(branch);

  assert.equal(result.coupled?.find((c) => c.id === "user-apps")?.merged, true);
  assert.notEqual(git(appsRoot, ["rev-parse", "HEAD"]), before, "user-apps moved");
  assert.deepEqual(asked, [{ filesystem: "user-apps", from: before }]);
  previews.delete(branch);
});

test("new item code base could not load is a warning on the promote, naming the item", async () => {
  const branch = "bos/testfixture-items-broken";
  await candidate(branch, "items/roleplay/plugin/index.js");
  asked.length = 0;
  answer = { ok: true, reloaded: [], reloadFailures: [{ itemId: "roleplay", error: "broken 0.4.0" }], assets: [], message: "New code failed to load: roleplay (broken 0.4.0) — see Settings → Hooks." };
  try {
    const result = await promote(branch);
    const warning = (result.warnings ?? []).find((w) => w.includes("roleplay"));
    assert.ok(warning, `expected a warning naming roleplay, got: ${JSON.stringify(result.warnings)}`);
    assert.match(warning, /broken 0\.4\.0/);
  } finally {
    answer = { ok: true, reloaded: ["roleplay"], reloadFailures: [], assets: [] };
    previews.delete(branch);
  }
});

test("a promote that did not move user-apps asks base nothing", async () => {
  const branch = "bos/testfixture-items-still";
  await candidate(branch, null);
  asked.length = 0;

  await promote(branch);

  assert.deepEqual(asked, []);
  previews.delete(branch);
});

test.after(() => {
  fakeBase.close();
  env.cleanup?.();
});

// 071 (SC-002): with TWO of the user's marketplaces, a branch scoped to one
// merges that one, leaves the other exactly where it was, and tells base which
// repository moved by ITS id — the GitFS id remote configs are tagged with.
test("with two marketplaces, promote merges the branch's one, never the other, and names it to base", async () => {
  const branch = "bos/testfixture-two-marketplaces";
  const team = ensureMarketplace(env.dataDir, "team-apps");
  await candidate(branch); // user-apps candidate scaffolding: code worktree, clone, base
  // Re-scope the branch to team-apps and mount THAT one, with an item change.
  setBranchScope(env.dataDir, branch, { kind: "marketplace-item", itemId: "notes", marketplaceId: "team-apps" });
  reviewRoots = { "team-apps": team };
  const dst = join(env.clones, branch, "user-marketplaces", "team-apps");
  await mountCoupled({ id: "team-apps", root: team, kind: "marketplace" }, dst, branch);
  mkdirSync(join(dst, "items", "notes"), { recursive: true });
  writeFileSync(join(dst, "items", "notes", "index.html"), "<p>notes 2</p>\n");
  git(dst, ["add", "-A"]);
  git(dst, ["commit", "-q", "-m", "notes 2"]);
  asked.length = 0;
  const appsBefore = git(appsRoot, ["rev-parse", "HEAD"]);
  const teamBefore = git(team, ["rev-parse", "HEAD"]);

  const result = await promote(branch);

  assert.equal(result.coupled?.find((c) => c.id === "team-apps")?.merged, true);
  assert.equal(result.coupled?.some((c) => c.id === "user-apps"), false, "the other marketplace is not part of this promote");
  assert.notEqual(git(team, ["rev-parse", "HEAD"]), teamBefore, "team-apps moved");
  assert.equal(git(appsRoot, ["rev-parse", "HEAD"]), appsBefore, "user-apps did not move");
  assert.deepEqual(asked, [{ filesystem: "team-apps", from: teamBefore }]);
  previews.delete(branch);
});
