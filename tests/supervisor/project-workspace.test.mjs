// 053 — a project WORKSPACE: a worktree of a registered project's own
// repository, on a `prj/*` branch, and nothing else.
//
// This file does not test intent. It drives the real entry points against real
// git repositories and then asks GIT, in each repository, what happened — the
// same rule tests/supervisor/branch-creation-repro.test.mjs was written under,
// for the same reason: three previous fixes to this subsystem were made by
// reasoning about which list a caller used, and each time the branch still
// appeared in the wrong repository.
//
// THREE DEFECTS IT EXISTS FOR, all of which a design review found by reading
// the code the first draft proposed to reuse:
//
//  1. THE COMMIT IS NOT IN THE HARNESS. `buildAndStart` is what runs
//     `git add -A` + `git commit` in a worktree (build.mjs:82-96); the harness
//     only STAGES (claude-runner.ts's stageAll). "A project needs no build" is
//     true; "a project needs nothing the build does" is false. Remove the build
//     without replacing the commit and every delegation silently discards
//     itself at the next worktree teardown.
//
//  2. THE REUSE CHECK REQUIRES node_modules. `isHealthyWorktree` ends on
//     `fs.stat(<wt>/node_modules)`, and its failure path is
//     `worktree remove --force` + `fs.rm`. A project worktree is never
//     hydrated, so inheriting that predicate means the SECOND provision
//     destroys the first one's uncommitted work.
//
//  3. PUSH-ON-MERGE PUSHES NOTHING. `runAutoPush` filters to `autoPush: true`
//     remotes, and `registerRepository` records a project's origin with
//     `autoPush: false`. The empty result is indistinguishable from success.
//
//   node --test tests/supervisor/project-workspace.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { makeSupervisorEnv, git } from "./_data-helpers.mjs";

const env = makeSupervisorEnv("project-workspace-");
const specsRoot = join(env.dataDir, "specs");
mkdirSync(specsRoot, { recursive: true });
process.env.BOS_SPECS_ROOT = specsRoot;

/** A registered project, laid out exactly as `registerRepository` leaves one:
 *  the repository lives OUTSIDE the specs root, its store root is a
 *  subdirectory of it (the offset the method declared), and the specs root
 *  reaches it by SYMLINK.
 *
 *  The symlink is the whole point of the shape. Resolving a path from the link
 *  rather than through it walks the data dir instead of the repository, which
 *  is how a spec write once landed at a repository root with no error. */
function makeProject(id, { offset = "openspec", defaultBranch = "main" } = {}) {
  const root = join(env.dataDir, "repositories", id);
  const storeRoot = offset ? join(root, offset) : root;
  mkdirSync(storeRoot, { recursive: true });
  git(root, ["init", "-q", "-b", defaultBranch]);
  writeFileSync(join(root, "README.md"), `${id}\n`);
  writeFileSync(
    join(storeRoot, "spec-store.json"),
    JSON.stringify({ label: id, owner: "user", writable: true, kind: "arbitrary" }, null, 2),
  );
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "Register with BrowserOS"]);
  symlinkSync(storeRoot, join(specsRoot, id), "dir");
  return root;
}

const projectRoot = makeProject("fpsoffice");
const otherRoot = makeProject("otherproj");

const { provisionWorkspace, commitWorkspace, mergeWorkspace, discardWorkspace, workspacePath } = await import(
  "../../tools/supervisor/lib/workspace.mjs"
);
const { state } = await import("../../tools/supervisor/lib/state.mjs");
state.baseBranch = "claude";

const BRANCH = "prj/testfixture-core";

function branches(root) {
  return git(root, ["branch", "--format=%(refname:short)"]).split("\n").map((s) => s.trim()).filter(Boolean);
}

test("provisioning a workspace touches the project and NOTHING of BrowserOS's", async () => {
  const w = await provisionWorkspace(BRANCH, "fpsoffice");
  try {
    assert.ok(existsSync(join(w.worktree, ".git")), "the workspace is a real worktree");
    assert.equal(git(w.worktree, ["rev-parse", "--abbrev-ref", "HEAD"]), BRANCH);
    assert.ok(branches(projectRoot).includes(BRANCH), "the branch exists in the PROJECT");

    // SC-003, asserted against the filesystem rather than against intent.
    assert.ok(!branches(env.repo).includes(BRANCH), "BrowserOS has no branch for it");
    assert.equal(git(env.repo, ["worktree", "list", "--porcelain"]).includes(w.worktree), false, "BrowserOS has no worktree for it");
    assert.ok(!existsSync(join(env.clones, BRANCH)), "no data clone");
    assert.ok(!existsSync(join(env.clones, "prj")), "no data clone directory at all");
    // A project is not built, served or previewed, so there is nothing a port
    // could mean. Absent from the record, not set to null.
    assert.ok(!("port" in w), "a workspace has no port");
    assert.ok(!("dataDir" in w), "a workspace has no data clone");

    // The branch does NOT leak into an unrelated registered project.
    assert.ok(!branches(otherRoot).includes(BRANCH), "another project is untouched");
  } finally {
    await discardWorkspace(BRANCH);
  }
});

test("two projects' identically-named branches get separate worktrees", async () => {
  const a = await provisionWorkspace(BRANCH, "fpsoffice");
  const b = await provisionWorkspace(BRANCH, "otherproj");
  try {
    assert.notEqual(a.worktree, b.worktree, "same slug, different projects, different paths");
    assert.equal(workspacePath("fpsoffice", BRANCH), a.worktree);
    assert.equal(workspacePath("otherproj", BRANCH), b.worktree);
    assert.equal(git(a.worktree, ["rev-parse", "--show-toplevel"]).replace(/\/private/, ""), a.worktree.replace(/\/private/, ""));
  } finally {
    await discardWorkspace(BRANCH);
  }
});

test("re-provisioning REUSES the worktree instead of destroying uncommitted work", async () => {
  // Defect 2. The preview path's reuse check requires node_modules; a project
  // worktree never has one, so an inherited predicate judges it unhealthy and
  // the next line is `worktree remove --force`. `/workspace/begin` is reached
  // on every spec file op, so this is not a cache miss — it is the agent's work.
  const first = await provisionWorkspace(BRANCH, "fpsoffice");
  try {
    writeFileSync(join(first.worktree, "in-flight.txt"), "work the agent has not committed yet\n");
    assert.ok(!existsSync(join(first.worktree, "node_modules")), "a project worktree is never hydrated");

    const second = await provisionWorkspace(BRANCH, "fpsoffice");

    assert.equal(second.worktree, first.worktree);
    assert.ok(existsSync(join(first.worktree, "in-flight.txt")), "uncommitted work survived re-provisioning");
  } finally {
    await discardWorkspace(BRANCH);
  }
});

test("commitWorkspace puts the agent's work on the branch ref", async () => {
  // Defect 1, asserted where it matters: against the BRANCH, not the worktree.
  // A file sitting in a worktree is not work that survives anything.
  const w = await provisionWorkspace(BRANCH, "fpsoffice");
  try {
    writeFileSync(join(w.worktree, "game.js"), "// the thing the user asked for\n");

    const res = await commitWorkspace(BRANCH, "fpsoffice");

    assert.equal(res.committed, true);
    assert.equal(git(projectRoot, ["show", `${BRANCH}:game.js`]), "// the thing the user asked for");
    assert.equal(git(w.worktree, ["status", "--porcelain"]), "", "nothing left uncommitted");
  } finally {
    await discardWorkspace(BRANCH);
  }
});

test("commitWorkspace reports 'nothing to commit' as such, not as a failure", async () => {
  const w = await provisionWorkspace(BRANCH, "fpsoffice");
  try {
    const res = await commitWorkspace(BRANCH, "fpsoffice");
    assert.equal(res.committed, false);
    assert.ok(res.head, "it still reports where the branch stands");
  } finally {
    await discardWorkspace(BRANCH);
  }
});

test("work left uncommitted in the workspace is never SILENTLY lost by a merge", async () => {
  // Defect 1, end to end and without naming the fix. A delegation leaves its
  // edits in the worktree; the merge's first act (inherited from the coupled-repo
  // promote) is `worktree remove --force`. So either the merge carries the work,
  // or it refuses — what it must not do is destroy the work and report success,
  // which is what reusing that function unchanged does.
  const root = makeProject("losswatch");
  const w = await provisionWorkspace(BRANCH, "losswatch");
  writeFileSync(join(w.worktree, "the-whole-game.js"), "// everything the agent produced\n");

  const res = await mergeWorkspace(BRANCH, "losswatch").catch((e) => ({ merged: false, reason: String(e?.message || e) }));

  let landed = null;
  try { landed = git(root, ["show", "main:the-whole-game.js"]); } catch { landed = null; }
  assert.ok(
    landed === "// everything the agent produced" || res.merged === false,
    `the merge reported ${JSON.stringify(res)} and the work is ${landed === null ? "GONE" : "present"}`,
  );
});

test("merge is REFUSED while a run is active on that branch", async () => {
  // 053 FR-005e. Merging deletes the branch and its worktree; doing that under a
  // delegation that is still writing produces exactly the half-delivered state
  // FR-005b exists to prevent, and leaves the conversation pointing at a branch
  // that no longer exists. A refusal the user can retry is strictly better.
  //
  // The design's first draft deferred this as "a change to BOS promote
  // semantics". It is not: BOS's promote is untouched, and this is a new route
  // deciding its own precondition.
  const { _setActiveRunProbeForTests } = await import("../../tools/supervisor/lib/conversations.mjs");
  const root = makeProject("busyproj");
  const w = await provisionWorkspace(BRANCH, "busyproj");
  writeFileSync(join(w.worktree, "wip.txt"), "mid-delegation\n");
  await commitWorkspace(BRANCH, "busyproj");

  _setActiveRunProbeForTests(async () => [{ runId: "r-1", conversationId: "c-1", agentId: "developer" }]);
  try {
    const res = await mergeWorkspace(BRANCH, "busyproj");

    assert.equal(res.merged, false);
    assert.match(res.reason, /in flight/i, "it says WHY, not just no");
    assert.match(res.reason, /r-1/, "and names the run, so the user can act on it");
    // NOTHING was destroyed: the branch, its worktree and the work are intact.
    assert.ok(branches(root).includes(BRANCH));
    assert.ok(existsSync(w.worktree));
    assert.equal(git(root, ["show", `${BRANCH}:wip.txt`]), "mid-delegation");
  } finally {
    _setActiveRunProbeForTests(null);
  }

  // And once the run ends, the same merge goes through.
  const after = await mergeWorkspace(BRANCH, "busyproj");
  assert.equal(after.merged, true);
  assert.equal(git(root, ["show", "main:wip.txt"]), "mid-delegation");
});

test("merge targets the project's DEFAULT branch, not whatever is checked out", async () => {
  // The reused coupled-repo merge reads the primary checkout's current branch
  // and falls back to the default only on a detached HEAD. Correct for a repo
  // BOS controls; wrong for one it merely contributes to (050 FR-003b). A user
  // who left their project on a topic branch must not find a feature in it.
  const root = makeProject("defaultproj");
  git(root, ["checkout", "-q", "-b", "some-topic"]);
  const beforeTopic = git(root, ["rev-parse", "some-topic"]);

  const w = await provisionWorkspace(BRANCH, "defaultproj");
  writeFileSync(join(w.worktree, "feature.txt"), "merged\n");
  await commitWorkspace(BRANCH, "defaultproj");

  const res = await mergeWorkspace(BRANCH, "defaultproj");

  assert.equal(res.merged, true);
  assert.equal(res.target, "main");
  assert.equal(git(root, ["show", "main:feature.txt"]), "merged");
  assert.equal(git(root, ["rev-parse", "some-topic"]), beforeTopic, "the checked-out topic branch is untouched");
  assert.ok(!branches(root).includes(BRANCH), "the feature branch is gone");
  assert.ok(!existsSync(w.worktree), "and so is its worktree");
});

test("merge does not commit the user's unrelated working-tree changes", async () => {
  // FR-005f. BOS is a contributor to a repository it does not own; sweeping a
  // user's unstaged edits into a merge commit is the same class of violation as
  // committing their source during a crash-recovery sweep.
  const root = makeProject("dirtyproj");
  writeFileSync(join(root, "user-wip.txt"), "the user's own unsaved edit\n");

  const w = await provisionWorkspace(BRANCH, "dirtyproj");
  writeFileSync(join(w.worktree, "feature.txt"), "merged\n");
  await commitWorkspace(BRANCH, "dirtyproj");

  const res = await mergeWorkspace(BRANCH, "dirtyproj");

  assert.equal(res.merged, true);
  assert.equal(git(root, ["show", "main:feature.txt"]), "merged");
  assert.match(git(root, ["status", "--porcelain"]), /user-wip\.txt/, "their edit is still theirs, still unstaged");
  assert.equal(
    git(root, ["log", "-1", "--name-only", "--format=", "main"]).includes("user-wip.txt"),
    false,
    "and it is not in the merge commit",
  );
});

test("merging a branch that does not exist is refused by NAME, not answered ok", async () => {
  const res = await mergeWorkspace("prj/testfixture-ghost", "fpsoffice").catch((e) => ({ error: e }));
  assert.ok(res.error || res.merged === false, "it does not report a successful merge of nothing");
  const message = String(res.error?.message ?? res.reason ?? "");
  assert.match(message, /prj\/testfixture-ghost/);
});

test("merge reports 'no remote configured' DISTINCTLY from 'pushed'", async () => {
  // Defect 3. `runAutoPush` returns [] both when nothing is configured and when
  // nothing has auto-push enabled — and every 050-registered project is
  // recorded with autoPush:false, so "pushed nothing" was the universal answer
  // and read as success (FR-005b).
  const root = makeProject("noremote");
  const w = await provisionWorkspace(BRANCH, "noremote");
  writeFileSync(join(w.worktree, "f.txt"), "x\n");
  await commitWorkspace(BRANCH, "noremote");

  const res = await mergeWorkspace(BRANCH, "noremote");

  assert.equal(res.merged, true);
  assert.equal(res.push.status, "none");
  assert.match(res.push.reason, /remote/i);
});

test("merge pushes a configured remote even though auto-push is off", async () => {
  // What `050` registration actually writes: `autoPush: false`. Choosing Merge
  // is a request to deliver the work; the auto-push preference governs
  // UNATTENDED pushes and must not silently suppress this one (FR-005d).
  const bare = join(env.dataDir, "remotes", "pushproj.git");
  mkdirSync(bare, { recursive: true });
  git(bare, ["init", "-q", "--bare", "-b", "main"]);

  const root = makeProject("pushproj");
  git(root, ["remote", "add", "origin", bare]);
  git(root, ["push", "-q", "origin", "main"]);

  const cfg = join(env.dataDir, "config");
  mkdirSync(cfg, { recursive: true });
  writeFileSync(
    join(cfg, "git-remotes.json"),
    JSON.stringify([{ name: "origin", url: bare, filesystem: "pushproj", autoPush: false }], null, 2),
  );

  const w = await provisionWorkspace(BRANCH, "pushproj");
  writeFileSync(join(w.worktree, "f.txt"), "pushed\n");
  await commitWorkspace(BRANCH, "pushproj");

  const res = await mergeWorkspace(BRANCH, "pushproj");

  assert.equal(res.merged, true);
  assert.equal(res.push.status, "pushed", `push did not happen: ${JSON.stringify(res.push)}`);
  assert.equal(git(bare, ["show", "main:f.txt"]), "pushed");
});

test("discard removes the project's branch and worktree, and nothing of BrowserOS's", async () => {
  const bosBranchesBefore = branches(env.repo);
  const w = await provisionWorkspace(BRANCH, "fpsoffice");
  writeFileSync(join(w.worktree, "scratch.txt"), "abandoned\n");

  const res = await discardWorkspace(BRANCH);

  assert.equal(res.ok, true);
  assert.ok(!branches(projectRoot).includes(BRANCH));
  assert.ok(!existsSync(w.worktree));
  assert.deepEqual(branches(env.repo), bosBranchesBefore);
});

test("a project branch never appears in the toolbar's branch source", async () => {
  // FR-007d. The top bar selects which BrowserOS build is being served, and a
  // project is not a BrowserOS. This needs no code: `listBranches` reads BOS's
  // own repository, where a `prj/*` branch does not exist — asserted rather than
  // implemented, because the day it stops being true is the day someone creates
  // one there by accident.
  const { listBranches } = await import("../../tools/supervisor/lib/preview.mjs");
  const w = await provisionWorkspace(BRANCH, "fpsoffice");
  try {
    assert.ok(existsSync(w.worktree));
    assert.ok(!(await listBranches()).includes(BRANCH));
  } finally {
    await discardWorkspace(BRANCH);
  }
});

test("a bos/ branch is refused by the workspace path", async () => {
  // The mirror image of `requireFeatureBranch` refusing `prj/*`. Neither guard
  // may be loosened to admit the other's branches — that mutual exclusion is
  // what makes the separation structural (FR-002b).
  await assert.rejects(() => provisionWorkspace("bos/testfixture-core", "fpsoffice"), /prj\//);
});

test.after(() => {
  for (const dir of [env.repo, env.dataDir, env.worktrees, env.clones]) rmSync(dir, { recursive: true, force: true });
});
