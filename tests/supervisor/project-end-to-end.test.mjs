// 053 SC-011 — the whole observed run, reproduced end to end.
//
// Every other test in this feature proves one layer. This one drives the
// sequence a user actually performs, against real git repositories, and asserts
// the property the incident violated at every step:
//
//     NOTHING writes outside the project's own repository.
//
// The run it reproduces: register a project → start a branch on it → delegate →
// the agent writes code → verify with the project's own commands → merge. What
// happened instead was a BrowserOS feature branch, a full BrowserOS source
// worktree, a degraded-to-full-copy clone of an 8.5 GB data directory, two
// `next build` runs, a game written into the VFS outside any repository, two
// further delegations to relocate and repair it, a branch the reconciler deleted
// twice mid-session, a PAT pasted into a tool call, and a user running the copy
// with none of the fixes.
//
// Driven at the Supervisor layer, where the filesystem consequences are: the
// delegation's own arm is asserted in tests/agent/project-delegation.test.ts,
// which can see the cwd handed to the harness.
//
//   node --test tests/supervisor/project-end-to-end.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { makeSupervisorEnv, git } from "./_data-helpers.mjs";

const env = makeSupervisorEnv("project-e2e-");
const specsRoot = join(env.dataDir, "specs");
mkdirSync(specsRoot, { recursive: true });
process.env.BOS_SPECS_ROOT = specsRoot;

/** BOS's own spec store, so the run happens in a realistic store set rather
 *  than one where the project is the only thing that could possibly be chosen. */
function makeUserSpecs() {
  const root = join(specsRoot, "user-specs");
  mkdirSync(root, { recursive: true });
  git(root, ["init", "-q", "-b", "main"]);
  writeFileSync(join(root, "spec-store.json"), JSON.stringify({ label: "User specs", owner: "user", writable: true, kind: "user-specs" }));
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "init"]);
  return root;
}

/** THE USER'S REPOSITORY. Registered exactly as `registerRepository` leaves one,
 *  with a remote, because delivery is half of what went wrong. */
function registerFpsOffice() {
  const bare = join(env.dataDir, "remotes", "fpsoffice.git");
  mkdirSync(bare, { recursive: true });
  git(bare, ["init", "-q", "--bare", "-b", "main"]);

  const root = join(env.dataDir, "repositories", "fpsoffice");
  const storeRoot = join(root, "openspec");
  mkdirSync(storeRoot, { recursive: true });
  git(root, ["init", "-q", "-b", "main"]);
  writeFileSync(join(root, "README.md"), "# FPS Office\n");
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fpsoffice", scripts: { test: "node check.js" } }, null, 2));
  // The project's OWN check — the only thing that can say whether it works.
  writeFileSync(join(root, "check.js"), "const fs=require('fs');if(!fs.existsSync('src/game.js'))process.exit(1);\n");
  writeFileSync(join(storeRoot, "spec-store.json"), JSON.stringify({ label: "FPS Office", owner: "user", writable: true, kind: "arbitrary" }));
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "Register with BrowserOS"]);
  git(root, ["remote", "add", "origin", bare]);
  git(root, ["push", "-q", "origin", "main"]);
  symlinkSync(storeRoot, join(specsRoot, "fpsoffice"), "dir");

  mkdirSync(join(env.dataDir, "config"), { recursive: true });
  writeFileSync(
    join(env.dataDir, "config", "git-remotes.json"),
    // autoPush FALSE, exactly as registration records it — the value that made
    // the merge push nothing and report success.
    JSON.stringify([{ name: "origin", url: bare, filesystem: "fpsoffice", autoPush: false }], null, 2),
  );
  return { root, bare };
}

const userSpecs = makeUserSpecs();
const { root: projectRoot, bare } = registerFpsOffice();

const { provisionWorkspace, commitWorkspace, mergeWorkspace } = await import("../../tools/supervisor/lib/workspace.mjs");
const { listBranches } = await import("../../tools/supervisor/lib/preview.mjs");
const { state } = await import("../../tools/supervisor/lib/state.mjs");
state.baseBranch = "claude";

const BRANCH = "prj/testfixture-playable";

function branchesIn(root) {
  return git(root, ["branch", "--format=%(refname:short)"]).split("\n").map((s) => s.trim()).filter(Boolean);
}

test("register → branch → delegate → verify → merge, without writing outside the project", async () => {
  const bosBranchesBefore = branchesIn(env.repo);
  const bosHeadBefore = git(env.repo, ["rev-parse", "HEAD"]);

  // ── 1. Start work on the project ──────────────────────────────────────────
  const ws = await provisionWorkspace(BRANCH, "fpsoffice");

  assert.ok(existsSync(join(ws.worktree, ".git")));
  assert.equal(git(ws.worktree, ["rev-parse", "--abbrev-ref", "HEAD"]), BRANCH);
  // SC-003: BrowserOS got nothing. No branch, no worktree, no data clone — and
  // no build, which is asserted by there being no build output to find.
  assert.deepEqual(branchesIn(env.repo), bosBranchesBefore, "BrowserOS has no branch for this");
  assert.ok(!git(env.repo, ["worktree", "list", "--porcelain"]).includes(ws.worktree));
  assert.ok(!existsSync(join(env.clones, "prj")), "no data clone of the 8.5 GB data directory");
  assert.ok(!existsSync(join(ws.worktree, ".next")), "nothing was built");
  // And it is not in the toolbar, because the toolbar lists BOS's own repo.
  assert.ok(!(await listBranches()).includes(BRANCH));

  // ── 2. The agent works, in the project ────────────────────────────────────
  // The whole repository is available: source at the root, specs in the folder
  // the method declared — which is ONE directory among the source, not the root
  // of anything. Reading that backwards is what put the game in the VFS.
  assert.ok(existsSync(join(ws.worktree, "openspec", "spec-store.json")), "the specs are inside the repository");
  assert.ok(existsSync(join(ws.worktree, "package.json")), "and so is the project's own toolchain");

  mkdirSync(join(ws.worktree, "src"), { recursive: true });
  writeFileSync(join(ws.worktree, "src", "game.js"), "// a playable core\n");
  writeFileSync(join(ws.worktree, "openspec", "notes.md"), "# how it works\n");

  // ── 3. The project's OWN check is the only green light ────────────────────
  // BOS declares no build command and runs no health gate, so this is what a
  // claim that the work functions has to rest on. Run in the workspace, against
  // the project's own package.json.
  const { execFileSync } = await import("node:child_process");
  execFileSync("node", ["check.js"], { cwd: ws.worktree });

  // ── 4. The work becomes commits ───────────────────────────────────────────
  const committed = await commitWorkspace(BRANCH, "fpsoffice");
  assert.equal(committed.committed, true);
  assert.equal(git(projectRoot, ["show", `${BRANCH}:src/game.js`]), "// a playable core");

  // ── 5. Merge and deliver ──────────────────────────────────────────────────
  const merged = await mergeWorkspace(BRANCH, "fpsoffice");

  assert.equal(merged.merged, true);
  assert.equal(merged.target, "main", "into the PROJECT's own default branch");
  assert.equal(merged.push.status, "pushed", `the work was delivered: ${JSON.stringify(merged.push)}`);
  assert.equal(git(bare, ["show", "main:src/game.js"]), "// a playable core");

  // ── The property the whole feature exists for ─────────────────────────────
  // Nothing landed anywhere but the project.
  assert.equal(git(env.repo, ["rev-parse", "HEAD"]), bosHeadBefore, "BrowserOS's base commit is unchanged");
  assert.deepEqual(branchesIn(env.repo), bosBranchesBefore, "and it has no leftover branch");
  assert.ok(!branchesIn(userSpecs).includes(BRANCH), "user-specs was never branched");
  assert.equal(
    git(userSpecs, ["log", "--oneline"]).split("\n").length,
    1,
    "and nothing was committed to it",
  );
  // No VFS decoy: the game is in git, not in a directory that merely looks right.
  const vfsRoot = join(env.dataDir, "vfs");
  const vfsEntries = existsSync(vfsRoot) ? readdirSync(vfsRoot) : [];
  assert.ok(!vfsEntries.includes("workspace"), "no /workspace/<project> tree outside any repository");
  assert.ok(!vfsEntries.includes("Projects"), "and /Projects is a mount, never a real directory");

  // The branch and its worktree are gone; the repository is clean.
  assert.ok(!branchesIn(projectRoot).includes(BRANCH));
  assert.ok(!existsSync(ws.worktree));
  assert.equal(git(projectRoot, ["status", "--porcelain"]), "", "the user's checkout is untouched");
});

test.after(() => {
  for (const dir of [env.repo, env.dataDir, env.worktrees, env.clones]) rmSync(dir, { recursive: true, force: true });
});
