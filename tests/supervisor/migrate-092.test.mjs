// 092: an app of spec-kit · BOS becomes upstream's project of features — its one
// spec, `items/<id>/spec/`, moves to `items/<id>/specs/001-<id>/`.
//
//   node --test tests/supervisor/migrate-092.test.mjs
//
// Before 092 an app under spec-kit was ONE spec: its `spec/` folder was the
// unit. Since 092 an app is a project of numbered features, and BOS reads a
// spec folder holding `spec.md` directly as one spec — so an unmigrated app
// would never get a second feature. Every checkout of the user's marketplaces
// is migrated: canonical data, and each data clone's (a worktree on its
// branch), each committed, so base and branch hold the same rename and merge.
// Real repositories, a real worktree, and a second run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findUnmigratedSpeckitApp, migrateSpeckitApps } from "../../tools/migrate/092-speckit-apps.mjs";

const git = (cwd, args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

function put(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
}

/** Canonical data with one marketplace `own`, committed, holding `items`. */
function layout(items, config) {
  const root = mkdtempSync(join(tmpdir(), "migrate-092-"));
  const C = join(root, "data");
  const clones = join(root, "clones");
  const own = join(C, "user-marketplaces", "own");
  mkdirSync(own, { recursive: true });
  git(own, ["init", "-q", "-b", "main"]);
  put(own, { "marketplace.json": JSON.stringify({ id: "own", items: [] }) });
  for (const [id, files] of Object.entries(items)) put(join(own, "items", id), files);
  git(own, ["add", "-A"]);
  git(own, ["commit", "-q", "-m", "apps"]);
  if (config) put(C, { "config/build-studio.json": JSON.stringify(config) });
  return { root, C, clones, own, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** A data clone whose marketplace is a worktree of canonical's, on `branch`. */
function clone(l, name, branch) {
  const wt = join(l.clones, "bos", name, "user-marketplaces", "own");
  mkdirSync(join(wt, ".."), { recursive: true });
  git(l.own, ["worktree", "add", "-q", "-b", branch, wt]);
  return wt;
}

const run = (l) => migrateSpeckitApps({ canonicalData: l.C, clonesDir: l.clones, log: () => {} });
const read = (...p) => readFileSync(join(...p), "utf8");

const BLOCKS = {
  "spec/spec.md": "# Falling Blocks\n",
  "spec/plan.md": "# Plan\n",
  "spec/mockup.html": "<html></html>\n",
  "spec/checklists/ux.md": "- [ ] CHK001\n",
  "app/index.html": "<p>blocks</p>\n",
};

test("a spec-kit app's one spec becomes its first feature, byte for byte, in one commit", async () => {
  const l = layout({ blocks: BLOCKS });
  try {
    assert.equal(await findUnmigratedSpeckitApp(l.C), join(l.own, "items", "blocks"));
    assert.equal((await run(l)).changed, true);
    const f = join(l.own, "items", "blocks", "specs", "001-blocks");
    for (const rel of ["spec.md", "plan.md", "mockup.html", "checklists/ux.md"]) {
      assert.equal(read(f, rel), BLOCKS[`spec/${rel}`], rel);
    }
    assert.equal(existsSync(join(l.own, "items", "blocks", "spec")), false, "the one-spec folder is gone");
    assert.deepEqual(JSON.parse(read(l.own, "items", "blocks", "specs", "spec-store.json")), {}, "found by its manifest, and still unbound: it follows the user's default");
    assert.equal(read(l.own, "items", "blocks", "app", "index.html"), "<p>blocks</p>\n", "its code is untouched");
    assert.equal(git(l.own, ["status", "--porcelain"]), "", "committed");
    assert.equal(git(l.own, ["log", "-1", "--format=%s"]), "BrowserOS: apps become spec-kit projects (specs/001-<app>/)");
    assert.equal(await findUnmigratedSpeckitApp(l.C), undefined);
    const head = git(l.own, ["rev-parse", "HEAD"]);
    assert.equal((await run(l)).changed, false, "a second run finds nothing");
    assert.equal(git(l.own, ["rev-parse", "HEAD"]), head);
  } finally {
    l.cleanup();
  }
});

test("a registered symlink migrates its checkout once without replacing the link", async () => {
  const l = layout({ blocks: BLOCKS });
  try {
    const checkout = join(l.root, "marketplace");
    renameSync(l.own, checkout);
    symlinkSync(checkout, l.own, "dir");

    assert.equal((await run(l)).changed, true, "linked marketplace is migrated");
    assert.equal(read(checkout, "items", "blocks", "specs", "001-blocks", "spec.md"), BLOCKS["spec/spec.md"]);
    assert.equal(existsSync(join(checkout, "items", "blocks", "spec")), false);
    assert.equal(lstatSync(l.own).isSymbolicLink(), true);
    assert.equal(git(checkout, ["status", "--porcelain"]), "");
    assert.equal(git(checkout, ["rev-list", "--count", "HEAD"]), "2", "one migration commit");
    const head = git(checkout, ["rev-parse", "HEAD"]);
    assert.equal((await run(l)).changed, false);
    assert.equal(git(checkout, ["rev-parse", "HEAD"]), head);
  } finally {
    l.cleanup();
  }
});

test("the migration commit updates only the moved catalog path, preserving its version", async () => {
  const l = layout({
    blocks: BLOCKS,
    other: { "spec/spec.md": "# Other\n", "spec/spec-store.json": '{"workflow":"bmad"}\n' },
  });
  try {
    const manifest = { id: "own", name: "Curated catalog", items: [
      { id: "blocks", name: "Curated Blocks", spec: { path: "items/blocks/spec", version: "3.4.5" }, tags: ["curated"] },
      { id: "other", spec: { path: "items/other/spec", version: "1.0.0" } },
    ] };
    put(l.own, { "marketplace.json": JSON.stringify(manifest, null, 2) + "\n" });
    git(l.own, ["add", "marketplace.json"]);
    git(l.own, ["commit", "-qm", "curated catalog"]);

    assert.equal((await run(l)).changed, true);
    manifest.items[0].spec.path = "items/blocks/specs";
    assert.deepEqual(JSON.parse(read(l.own, "marketplace.json")), manifest);
    assert.equal(JSON.parse(git(l.own, ["show", "HEAD:marketplace.json"])).items[0].spec.version, "3.4.5");
    assert.equal(git(l.own, ["status", "--porcelain"]), "");
  } finally {
    l.cleanup();
  }
});

test("its binding moves with it; another method's app, an app in another folder and an app with no spec stay", async () => {
  const l = layout({
    bound: { "spec/spec.md": "# Bound\n", "spec/spec-store.json": '{ "workflow": "spec-kit" }\n' },
    bmad: { "spec/spec.md": "# B\n", "spec/spec-store.json": JSON.stringify({ workflow: "bmad" }) },
    tracker: { "openspec/spec-store.json": JSON.stringify({ workflow: "openspec" }), "openspec/changes/x/proposal.md": "# x\n" },
    bare: { "app/index.html": "<p/>\n" },
  });
  try {
    await run(l);
    assert.equal(read(l.own, "items", "bound", "specs", "spec-store.json"), '{ "workflow": "spec-kit" }\n', "moved as it was");
    assert.equal(read(l.own, "items", "bound", "specs", "001-bound", "spec.md"), "# Bound\n");
    assert.equal(existsSync(join(l.own, "items", "bound", "specs", "001-bound", "spec-store.json")), false);
    assert.equal(read(l.own, "items", "bmad", "spec", "spec.md"), "# B\n");
    assert.equal(existsSync(join(l.own, "items", "tracker", "specs")), false);
    assert.equal(existsSync(join(l.own, "items", "bare", "specs")), false);
  } finally {
    l.cleanup();
  }
});

test("an unbound app follows the user's default: not migrated when that is another method", async () => {
  const l = layout({ blocks: BLOCKS }, { defaultMethod: "bmad" });
  try {
    assert.equal((await run(l)).changed, false);
    assert.equal(await findUnmigratedSpeckitApp(l.C), undefined);
  } finally {
    l.cleanup();
  }
});

test("every data clone's checkout is migrated and committed on its branch, so base and branch merge", async () => {
  const l = layout({ blocks: BLOCKS });
  try {
    const wt = clone(l, "testfixture-apps", "bos/testfixture-apps");
    put(join(wt, "items", "lander"), { "spec/spec.md": "# Lander\n" });
    git(wt, ["add", "-A"]);
    git(wt, ["commit", "-q", "-m", "lander, on the branch"]);
    await run(l);
    assert.equal(read(wt, "items", "lander", "specs", "001-lander", "spec.md"), "# Lander\n");
    assert.equal(read(wt, "items", "blocks", "specs", "001-blocks", "spec.md"), "# Falling Blocks\n");
    assert.equal(git(wt, ["status", "--porcelain"]), "");
    assert.equal(git(wt, ["rev-parse", "--abbrev-ref", "HEAD"]), "bos/testfixture-apps", "committed on the clone's own branch");
    git(l.own, ["merge", "-q", "--no-edit", "bos/testfixture-apps"]);
    assert.equal(read(l.own, "items", "lander", "specs", "001-lander", "spec.md"), "# Lander\n");
  } finally {
    l.cleanup();
  }
});

test("an app holding both layouts is refused, naming it — nothing is guessed", async () => {
  const l = layout({ blocks: { ...BLOCKS, "specs/001-blocks/spec.md": "# other\n" } });
  try {
    await assert.rejects(run(l), /items\/blocks/);
  } finally {
    l.cleanup();
  }
});
