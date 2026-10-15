// 053 FR-002b — the /__supervisor/workspace/* control surface, and the mutual
// exclusion that makes a project branch's separation structural.
//
// The guards are the mechanism, not an oversight. `requireFeatureBranch`
// refuses `prj/*` on every BrowserOS route, and `requireProjectBranch` refuses
// `bos/*` on every route here. Neither can be loosened to admit the other's
// branches, so the four places that must skip a project branch — preview
// restoration, the toolbar listing, feature-branch reclamation and the
// Supervisor's own guard — skip it with no code written at any of them.
//
// Driven through handleControl over a real HTTP server, the technique
// tests/supervisor/control.test.mjs uses: status codes and bodies are what a
// caller actually sees, and a route that throws the right error with the wrong
// status is still a route a caller cannot act on.
//
//   node --test tests/supervisor/project-workspace-control.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, writeFileSync, symlinkSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeSupervisorEnv, git } from "./_data-helpers.mjs";

const env = makeSupervisorEnv("workspace-control-");
const specsRoot = join(env.dataDir, "specs");
mkdirSync(specsRoot, { recursive: true });
process.env.BOS_SPECS_ROOT = specsRoot;

function makeProject(id) {
  const root = join(env.dataDir, "repositories", id);
  const storeRoot = join(root, "openspec");
  mkdirSync(storeRoot, { recursive: true });
  git(root, ["init", "-q", "-b", "main"]);
  writeFileSync(join(root, "README.md"), `${id}\n`);
  writeFileSync(join(storeRoot, "spec-store.json"), JSON.stringify({ label: id, owner: "user", writable: true, kind: "arbitrary" }));
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "init"]);
  symlinkSync(storeRoot, join(specsRoot, id), "dir");
  return root;
}
const projectRoot = makeProject("fpsoffice");

const { handleControl } = await import("../../tools/supervisor/lib/control.mjs");
const { state } = await import("../../tools/supervisor/lib/state.mjs");
state.baseBranch = "claude";

const server = http.createServer((req, res) => {
  const sub = req.url.replace(/^\/__supervisor\/?/, "").split("?")[0];
  void handleControl(req, res, sub);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;

async function post(sub, body) {
  const res = await fetch(`${origin}/__supervisor/${sub}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const BRANCH = "prj/testfixture-core";

test("workspace/begin provisions a project worktree and reports it", async () => {
  const res = await post("workspace/begin", { branch: BRANCH, repoId: "fpsoffice" });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.ok(res.body.worktree, "the caller is told where it is");
  assert.ok(existsSync(join(res.body.worktree, ".git")));
  // It is a worktree of the PROJECT, never of BrowserOS.
  assert.equal(git(res.body.worktree, ["rev-parse", "--abbrev-ref", "HEAD"]), BRANCH);
  assert.ok(git(projectRoot, ["branch", "--format=%(refname:short)"]).split("\n").includes(BRANCH));
});

test("workspace/commit reports what it committed", async () => {
  const begun = await post("workspace/begin", { branch: BRANCH, repoId: "fpsoffice" });
  writeFileSync(join(begun.body.worktree, "game.js"), "// work\n");

  const res = await post("workspace/commit", { branch: BRANCH });

  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.committed, true);
  assert.ok(res.body.head);
  assert.equal(git(projectRoot, ["show", `${BRANCH}:game.js`]), "// work");
});

test("workspace/merge reports the target and the push state separately", async () => {
  const res = await post("workspace/merge", { branch: BRANCH });
  assert.equal(res.status, 200);
  assert.equal(res.body.merged, true);
  assert.equal(res.body.target, "main");
  // "there is no remote" is its own answer, never the same value as "pushed".
  assert.equal(res.body.push.status, "none");
  assert.equal(git(projectRoot, ["show", "main:game.js"]), "// work");
});

test("every workspace route refuses a bos/ branch, and says where it belongs", async () => {
  for (const sub of ["workspace/begin", "workspace/commit", "workspace/merge", "workspace/discard"]) {
    const res = await post(sub, { branch: "bos/testfixture-core", repoId: "fpsoffice" });
    assert.equal(res.status, 500, `${sub} rejected`);
    assert.equal(res.body.ok, false);
    assert.match(res.body.error, /prj\//, `${sub} names the expected shape`);
    assert.match(res.body.error, /BrowserOS/, `${sub} says which surface a bos branch belongs to`);
  }
});

test("the BrowserOS routes refuse a prj/ branch, and name the project route", async () => {
  // R2: the guard stays strict; only the message gets smarter. A `prj/*` branch
  // reaching a BOS control path should read as "wrong surface", not as a
  // malformed name.
  for (const sub of ["begin", "build", "discard", "pin"]) {
    const res = await post(sub, { branch: BRANCH, version: "preview" });
    assert.equal(res.body.ok, false, `${sub} rejected`);
    assert.match(res.body.error, /workspace/, `${sub} points at the project route: ${res.body.error}`);
  }
});

test("workspace/begin requires a repoId", async () => {
  const res = await post("workspace/begin", { branch: "prj/testfixture-two" });
  assert.equal(res.body.ok, false);
  assert.match(res.body.error, /repoId/);
});

test("workspace/discard removes the branch and is idempotent", async () => {
  const begun = await post("workspace/begin", { branch: "prj/testfixture-three", repoId: "fpsoffice" });
  assert.ok(existsSync(begun.body.worktree));

  const first = await post("workspace/discard", { branch: "prj/testfixture-three" });
  assert.equal(first.body.ok, true);
  assert.ok(!existsSync(begun.body.worktree));

  // Discarding what is already gone is success, not an error — a cleanup path
  // that throws on an absent target is one callers learn to wrap in a try.
  const second = await post("workspace/discard", { branch: "prj/testfixture-three" });
  assert.equal(second.body.ok, true);
});

test.after(async () => {
  await new Promise((r) => server.close(r));
  for (const dir of [env.repo, env.dataDir, env.worktrees, env.clones]) rmSync(dir, { recursive: true, force: true });
});
