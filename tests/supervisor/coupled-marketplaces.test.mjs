// A branch couples the ONE marketplace its scope names — never a fixed
// `user-apps`, never every marketplace (071, US3, FR-024, FR-060).
//
//   node --test tests/supervisor/coupled-marketplaces.test.mjs
//
// coupledReposFor (tools/supervisor/lib/coupled-repos.mjs) returned
//
//     const apps = { id: "user-apps", root: APPS_REPO, kind: "user-apps", dst: path.join(dataDir, "user-apps") };
//
// for every marketplace-item branch and every UNSCOPED one. With several
// marketplaces that would branch the wrong repository — the user's work lands
// where nothing promotes it — or, unscoped, a repository nobody chose.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSupervisorEnv, makeSpecStore, git } from "./_data-helpers.mjs";
import { buildUserMarketplaces } from "../fixtures/user-marketplaces.mjs";

const env = makeSupervisorEnv("coupled-marketplaces-");
const { coupledReposFor, mountCoupled } = await import("../../tools/supervisor/lib/coupled-repos.mjs");
const { initLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);

const specsRoot = join(env.dataDir, "specs");
mkdirSync(specsRoot, { recursive: true });
makeSpecStore(specsRoot, "user-specs", "master");
const { team } = buildUserMarketplaces(env.dataDir);

function scope(branch, s) {
  const file = join(env.dataDir, "system", "branch-scopes.json");
  mkdirSync(join(env.dataDir, "system"), { recursive: true });
  let all = {};
  if (existsSync(file)) all = JSON.parse(readFileSync(file, "utf8"));
  all[branch] = s;
  writeFileSync(file, JSON.stringify(all, null, 2));
}

const wt = "/fake/worktree";
const clone = "/fake/clone";

test("a marketplace-item branch couples exactly its scope's marketplace, mounted in the data clone", async () => {
  scope("bos/testfixture-team-app", { kind: "marketplace-item", itemId: "notes", marketplaceId: "team-apps" });
  const repos = await coupledReposFor(wt, clone, "bos/testfixture-team-app");
  assert.deepEqual(repos.map((r) => ({ id: r.id, kind: r.kind, root: r.root, dst: r.dst })), [
    { id: "team-apps", kind: "marketplace", root: team, dst: join(clone, "user-marketplaces", "team-apps") },
  ]);
});

test("an unscoped branch couples BOS's own user-specs only — never a marketplace nobody chose", async () => {
  const repos = await coupledReposFor(wt, clone, "bos/testfixture-unscoped-071");
  assert.deepEqual(repos.map((r) => r.id), ["user-specs"]);
});

test("a scope naming a marketplace that does not exist couples nothing, and says so", async () => {
  scope("bos/testfixture-ghost-app", { kind: "marketplace-item", marketplaceId: "ghost" });
  assert.deepEqual(await coupledReposFor(wt, clone, "bos/testfixture-ghost-app"), []);
});

test("a marketplace mounts on the branch off its own default", async () => {
  scope("bos/testfixture-mount-team", { kind: "marketplace-item", marketplaceId: "team-apps" });
  const [repo] = await coupledReposFor(wt, join(env.clones, "bos", "testfixture-mount-team"), "bos/testfixture-mount-team");
  await mountCoupled(repo, repo.dst, "bos/testfixture-mount-team");
  assert.equal(git(repo.dst, ["rev-parse", "--abbrev-ref", "HEAD"]), "bos/testfixture-mount-team");
  assert.equal(git(team, ["rev-parse", "bos/testfixture-mount-team"]), git(team, ["rev-parse", "main"]));
});
