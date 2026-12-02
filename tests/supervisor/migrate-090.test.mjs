// 090: a repository registered under spec-kit's EARLIER layout (store at
// `<repo>/specs/`, units in Project folders) keeps it, bound to the flavor that
// is that layout — `spec-kit-bos` — because `spec-kit` is now upstream's own
// layout (store at the repository root, `specs/` its section) and would list
// nothing there.
//
//   node --test tests/supervisor/migrate-090.test.mjs
//
// Real repositories in real directories, and a second run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findUnmigratedSpeckitRepository, migrateSpeckitRepositories } from "../../tools/migrate/090-speckit-repositories.mjs";

const git = (cwd, args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

function layout() {
  const root = mkdtempSync(join(tmpdir(), "migrate-090-"));
  const C = join(root, "data");
  mkdirSync(join(C, "specs"), { recursive: true });
  return { root, C, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** A registered repository whose store is `<repo>/<storeDir>`, linked as `<data>/specs/<id>`. */
function repository(l, id, storeDir, manifest) {
  const repo = join(l.C, "repositories", id);
  const store = storeDir ? join(repo, storeDir) : repo;
  mkdirSync(store, { recursive: true });
  git(repo, ["init", "-q"]);
  writeFileSync(join(repo, "README.md"), "# r\n");
  writeFileSync(join(store, "spec-store.json"), JSON.stringify({ label: id, owner: "user", writable: true, kind: "arbitrary", ...manifest }, null, 2) + "\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "Register with BrowserOS"]);
  symlinkSync(store, join(l.C, "specs", id));
  return { repo, store };
}

const run = (l) => migrateSpeckitRepositories({ canonicalData: l.C, log: () => {} });
const manifest = (p) => JSON.parse(readFileSync(join(p, "spec-store.json"), "utf8"));

test("a spec-kit repository on the earlier layout is bound to spec-kit-bos, in one commit of that file alone", async () => {
  const l = layout();
  try {
    const { repo, store } = repository(l, "shop", "specs", { method: "spec-kit" });
    writeFileSync(join(repo, "README.md"), "# edited, not ours to commit\n");
    assert.equal(await findUnmigratedSpeckitRepository(join(l.C, "specs"), l.C), store);
    assert.equal((await run(l)).changed, true);
    const m = manifest(store);
    assert.equal(m.workflow, "spec-kit-bos");
    assert.equal(m.method, undefined);
    assert.equal(m.label, "shop", "the rest of the manifest is kept");
    assert.equal(git(repo, ["log", "-1", "--format=%s"]), "BrowserOS: keep spec-kit's earlier layout (spec-kit · BOS)");
    assert.equal(git(repo, ["show", "--name-only", "--format=", "HEAD"]), "specs/spec-store.json");
    assert.match(git(repo, ["status", "--porcelain"]), /README\.md/, "the user's own change stays uncommitted");
    assert.equal(await findUnmigratedSpeckitRepository(join(l.C, "specs"), l.C), undefined);
    assert.equal((await run(l)).changed, false, "a second run finds nothing");
  } finally {
    l.cleanup();
  }
});

test("an unbound one is pinned only when the user's default was spec-kit", async () => {
  const l = layout();
  try {
    const { store } = repository(l, "shop", "specs", {});
    mkdirSync(join(l.C, "config"), { recursive: true });
    writeFileSync(join(l.C, "config", "build-studio.json"), JSON.stringify({ defaultMethod: "bmad" }));
    assert.equal((await run(l)).changed, false);
    assert.equal(manifest(store).workflow, undefined);
    writeFileSync(join(l.C, "config", "build-studio.json"), JSON.stringify({}));
    assert.equal((await run(l)).changed, true);
    assert.equal(manifest(store).workflow, "spec-kit-bos");
  } finally {
    l.cleanup();
  }
});

test("other repositories are left alone: another method, a store elsewhere, upstream's own layout", async () => {
  const l = layout();
  try {
    const os = repository(l, "os", "openspec", { method: "openspec" });
    const bmad = repository(l, "bm", "specs", { method: "bmad" });
    const vanilla = repository(l, "va", "", { workflow: "spec-kit" });
    assert.equal((await run(l)).changed, false);
    assert.equal(manifest(os.store).method, "openspec");
    assert.equal(manifest(bmad.store).method, "bmad");
    assert.equal(manifest(vanilla.store).workflow, "spec-kit");
  } finally {
    l.cleanup();
  }
});
