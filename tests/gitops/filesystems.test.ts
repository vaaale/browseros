// Unit tests for src/lib/gitops/filesystems.ts's getAvailableGitFsInstances() —
// specifically the hasGitDir() guard on the spec-store loop. Before this guard
// existed, every listStores() result (including an item-owned store, rooted at
// a bare subdirectory of the user's marketplace repo with no .git of its own) was
// pushed unconditionally as a pushable/pullable "GitFS instance" in Settings ->
// Versions — a remote add/push/pull against it would silently act on the WHOLE
// marketplace repo instead of the one item it claimed to be scoped to.
// (071: the marketplace is one of the user's, at user-marketplaces/<id>.)
//   npm run test:unit -- tests/gitops/filesystems.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdirSync, writeFileSync, symlinkSync, realpathSync } from "fs";
import { execFileSync } from "child_process";
import { useTestDataDir } from "../services/_test-env";
import { getAvailableGitFsInstances } from "../../src/lib/gitops/filesystems";

test("an item-owned spec store never appears as a GitFS instance (it owns no .git of its own)", async () => {
  const { dir, cleanup } = useTestDataDir("filesystems-item-store-excluded");
  try {
    // A real, directory-scanned store (owns its own .git) — must still appear.
    const userSpecsDir = join(dir, "specs", "user-specs");
    mkdirSync(userSpecsDir, { recursive: true });
    writeFileSync(join(userSpecsDir, "spec-store.json"), JSON.stringify({ label: "User specs", owner: "user", writable: true, requiresPromote: false }));
    execFileSync("git", ["init", "-q"], { cwd: userSpecsDir });

    // An item-owned store — rooted at <itemPath>/spec, a bare subdirectory of
    // the user's marketplace, with no .git of its own.
    const itemPath = join(dir, "user-marketplaces", "own", "items", "widget");
    mkdirSync(join(itemPath, "spec"), { recursive: true });
    writeFileSync(join(itemPath, "spec", "spec.md"), "# Widget\n");
    mkdirSync(join(dir, "system"), { recursive: true });
    symlinkSync(itemPath, join(dir, "system", "widget"));

    const instances = await getAvailableGitFsInstances();
    expect(instances.find((i) => i.id === "user-specs")).toBeTruthy();
    expect(instances.find((i) => i.id === "item-widget")).toBeUndefined();
  } finally {
    await cleanup();
  }
});

// 050 — a registered project repository keeps its specs in a SUBDIRECTORY of
// its repo (`<repo>/openspec`, where the framework's own CLI expects them), so
// the store root is that folder and the `.git` lives one level up. Guarding on
// hasGitDir(store.root) found nothing there and skipped the store silently: it
// never appeared in the GitFS instances list, so Settings -> Repositories found
// no matching instance for the row, `canSync` was false, and the Push/Pull
// buttons simply did not render for every project repository.
//   npm run test:unit -- tests/gitops/filesystems.test.ts
test("a project store whose repo is one level up appears, rooted at the REPO", async () => {
  const { dir, cleanup } = useTestDataDir("filesystems-subdirectory-store");
  try {
    // <data>/repositories/fpsoffice/.git  +  <data>/repositories/fpsoffice/openspec
    const repoDir = join(dir, "repositories", "fpsoffice");
    const storeDir = join(repoDir, "openspec");
    mkdirSync(storeDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    writeFileSync(
      join(storeDir, "spec-store.json"),
      JSON.stringify({ label: "FPS Office", owner: "marketplace", writable: true, requiresPromote: false, kind: "arbitrary" }),
    );
    // Registered the way registerRepository does it: a symlink under the specs root.
    mkdirSync(join(dir, "specs"), { recursive: true });
    symlinkSync(storeDir, join(dir, "specs", "fpsoffice"));

    const instances = await getAvailableGitFsInstances();
    const found = instances.find((i) => i.id === "fpsoffice");
    expect(found).toBeTruthy();
    // The git root, not the store root — it is where every git operation must run.
    expect(found!.root).toBe(realpathSync(repoDir));
  } finally {
    await cleanup();
  }
});

// The companion to the first test, with the guard made load-bearing: on a real
// deployment the user's marketplace IS a git repo (071: every one under
// user-marketplaces/ is), so an item store's repoRoot has a `.git`. Walking up to
// repoRoot for the hasGitDir check therefore re-admits every item store unless
// item ownership is excluded explicitly — and each one would present itself as
// a filesystem scoped to a single item while acting on the WHOLE marketplace repo.
test("an item-owned store stays excluded even though its marketplace repo has a .git", async () => {
  const { dir, cleanup } = useTestDataDir("filesystems-item-store-excluded-real-repo");
  try {
    const userApps = join(dir, "user-marketplaces", "own");
    const itemPath = join(userApps, "items", "widget");
    mkdirSync(join(itemPath, "spec"), { recursive: true });
    writeFileSync(join(itemPath, "spec", "spec.md"), "# Widget\n");
    execFileSync("git", ["init", "-q"], { cwd: userApps });

    const instances = await getAvailableGitFsInstances();
    expect(instances.find((i) => i.id === "item-widget")).toBeUndefined();
    // The shared repo itself is still offered, once, under its own id.
    expect(instances.filter((i) => i.root === realpathSync(userApps))).toHaveLength(1);
  } finally {
    await cleanup();
  }
});
