// 053 FR-004 — a registered project is reachable at /Projects/<id>, rooted at
// the REPOSITORY, and the old /Specs/<id> prefix refuses rather than falls
// through.
//
// TWO FAILURES THIS PINS, both of which look identical to "it worked":
//
//  1. THE DECOY. `unregisterMount` does not fail closed — `findMount` returns
//     null and the path falls through to the plain VFS, which happily creates
//     `data/vfs/Specs/<id>/…`. A write there reads back perfectly and never
//     reaches the repository (050 FR-003c). Retiring `/Specs/<id>` by
//     UNREGISTERING it would therefore be worse than leaving it: only a
//     registered backend can refuse. The mount IS the refusal.
//
//  2. THE SWEEP. SpecFS's crash-recovery sweep commits whatever it finds
//     uncommitted, and is kept off a user's source today only because a
//     project's spec folder is a SUBDIRECTORY (`repoOffset` scopes it). Mount
//     the repository root with an empty offset and that protection is gone
//     while the sweep remains — so BOS would commit a user's unstaged edits
//     under a chore message, in a repository it merely contributes to.
//
//   npm run test:unit -- tests/specs/project-mount.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "fs";
import { execFileSync } from "child_process";
import { useTestDataDir } from "../services/_test-env";
import * as vfs from "../../src/os/vfs";
import { withFeatureScope } from "../../src/lib/specs/feature-context";
import { remountSpecStores } from "../../src/lib/specs/spec-mount";
import { storeMountPath, storeContentPath, listStores } from "../../src/lib/specs/stores";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A registered project, as `registerRepository` leaves one. */
function registerProject(dataDir: string, id: string, offset = "openspec"): string {
  const repoRoot = join(dataDir, "repositories", id);
  const storeRoot = offset ? join(repoRoot, offset) : repoRoot;
  mkdirSync(storeRoot, { recursive: true });
  git(repoRoot, ["init", "-q", "-b", "main"]);
  // Real project source, including the dot-prefixed files that ARE source.
  writeFileSync(join(repoRoot, ".gitignore"), "node_modules/\n");
  writeFileSync(join(repoRoot, "README.md"), `# ${id}\n`);
  mkdirSync(join(repoRoot, "src"), { recursive: true });
  writeFileSync(join(repoRoot, "src", "main.js"), "// game\n");
  writeFileSync(
    join(storeRoot, "spec-store.json"),
    JSON.stringify({ label: id, owner: "user", writable: true, requiresPromote: false, kind: "arbitrary" }, null, 2),
  );
  git(repoRoot, ["add", "-A"]);
  git(repoRoot, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]);
  const specs = join(dataDir, "specs");
  mkdirSync(specs, { recursive: true });
  execFileSync("ln", ["-s", storeRoot, join(specs, id)]);
  return repoRoot;
}

test("a project mounts at /Projects/<id>, rooted at the REPOSITORY", async () => {
  const { dir, cleanup } = useTestDataDir("project-mount-root");
  try {
    registerProject(dir, "fpsoffice");
    await remountSpecStores();

    const names = (await vfs.list("/Projects/fpsoffice")).map((e) => e.name).sort();

    // The repository root, with the spec directory as ONE ENTRY AMONG the
    // source — not the other way around, which is what the orchestrator guessed
    // and why the game went into the VFS.
    expect(names).toContain("src");
    expect(names).toContain("README.md");
    expect(names).toContain("openspec");
    expect(await vfs.readText("/Projects/fpsoffice/src/main.js")).toBe("// game\n");
  } finally {
    await cleanup();
  }
});

test("dot-prefixed project files are listed — they are source, not store internals", async () => {
  // FR-004d. SpecFS hides every dot entry, which is right for a spec store and
  // wrong for a code tree: at a repository root it hides .gitignore, .github/,
  // .eslintrc — files an agent asked to work on the project must be able to see.
  const { dir, cleanup } = useTestDataDir("project-mount-dotfiles");
  try {
    registerProject(dir, "fpsoffice");
    await remountSpecStores();

    const names = (await vfs.list("/Projects/fpsoffice")).map((e) => e.name);
    expect(names).toContain(".gitignore");
    expect(await vfs.readText("/Projects/fpsoffice/.gitignore")).toBe("node_modules/\n");
  } finally {
    await cleanup();
  }
});

test("a write on a project branch lands in that REPOSITORY, and commits", async () => {
  // SC-004, asserted by diffing the repository rather than by reading the write
  // back — reading back is exactly what the decoy passes.
  const { dir, cleanup } = useTestDataDir("project-mount-write");
  try {
    const repoRoot = registerProject(dir, "fpsoffice");
    await remountSpecStores();

    await withFeatureScope({ branch: "prj/testfixture-core" }, async () => {
      await vfs.writeText("/Projects/fpsoffice/src/level.js", "// a level\n");
    });

    // With no Supervisor, SpecFS self-provisions the branch worktree — of THIS
    // repository, because the mount is rooted at it. The content must be at the
    // path given, relative to the repository root and not to any spec folder.
    const { encodeBranchDir } = await import("../../src/lib/specs/feature-id");
    const wt = join(dir, "specs", ".worktrees", encodeBranchDir("prj/testfixture-core"));
    expect(readFileSync(join(wt, "src", "level.js"), "utf8")).toBe("// a level\n");
    expect(existsSync(join(dir, "vfs", "Projects"))).toBe(false);

    // And it is a real branch in the real repository, not a loose directory.
    expect(git(repoRoot, ["branch", "--format=%(refname:short)"]).split("\n")).toContain("prj/testfixture-core");
  } finally {
    await cleanup();
  }
});

test("a write with NO active branch is refused", async () => {
  // The branch-coupled contract 050 FR-003b already requires: BOS is a
  // contributor to a repository it does not own, and an unbranched write would
  // land straight on whatever that repository has checked out.
  const { dir, cleanup } = useTestDataDir("project-mount-nobranch");
  try {
    registerProject(dir, "fpsoffice");
    await remountSpecStores();
    await expect(vfs.writeText("/Projects/fpsoffice/src/level.js", "x")).rejects.toThrow(/feature/i);
  } finally {
    await cleanup();
  }
});

test("the retired /Specs/<project-id> prefix is REFUSED by name, and writes no decoy", async () => {
  const { dir, cleanup } = useTestDataDir("project-mount-retired");
  try {
    registerProject(dir, "fpsoffice");
    await remountSpecStores();

    // Read and write both refuse, and the message names the replacement.
    await expect(vfs.list("/Specs/fpsoffice")).rejects.toThrow(/\/Projects\/fpsoffice/);
    await expect(vfs.readText("/Specs/fpsoffice/openspec/spec.md")).rejects.toThrow(/\/Projects\/fpsoffice/);
    await expect(
      withFeatureScope({ branch: "prj/testfixture-core" }, () =>
        vfs.writeText("/Specs/fpsoffice/changes/x/proposal.md", "decoy"),
      ),
    ).rejects.toThrow(/\/Projects\/fpsoffice/);

    // SC-005: and nothing was created under the plain VFS. This is the half
    // that unregistering gets wrong — the write succeeds, reads back, and never
    // reaches the repository.
    expect(existsSync(join(dir, "vfs", "Specs", "fpsoffice"))).toBe(false);
  } finally {
    await cleanup();
  }
});

test("the retired prefix is for PROJECTS only — BOS's own stores keep /Specs", async () => {
  // `/Specs` must go on meaning "a spec store BrowserOS owns" (FR-004a). The
  // discrimination is asserted directly, because getting it wrong in the other
  // direction — retiring `/Specs/user-specs` — would refuse the path every
  // seeded prompt, skill and doc in the product names.
  const { dir, cleanup } = useTestDataDir("project-mount-own-stores");
  try {
    registerProject(dir, "fpsoffice");
    const ownStore = join(dir, "specs", "user-specs");
    mkdirSync(ownStore, { recursive: true });
    git(ownStore, ["init", "-q", "-b", "main"]);
    writeFileSync(join(ownStore, "spec-store.json"), JSON.stringify({ label: "User", owner: "user", writable: true, kind: "user-specs" }));
    writeFileSync(join(ownStore, "note.md"), "mine\n");
    git(ownStore, ["add", "-A"]);
    git(ownStore, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]);
    await remountSpecStores();

    const stores = await listStores();
    const own = stores.find((s) => s.id === "user-specs")!;
    const project = stores.find((s) => s.id === "fpsoffice")!;

    expect(storeMountPath(own)).toBe("/Specs/user-specs");
    expect(storeMountPath(project)).toBe("/Projects/fpsoffice");

    // Only the project's old path refuses; BOS's own is a live mount.
    const { RetiredMountError } = await import("../../src/lib/specs/project-fs");
    await expect(vfs.list("/Specs/fpsoffice")).rejects.toThrow(RetiredMountError);
    await expect(vfs.list("/Specs/user-specs")).resolves.toBeDefined();
    // And a BOS-owned store never acquires a /Projects mount — one path per store.
    await expect(vfs.list("/Projects/user-specs")).rejects.toThrow();
  } finally {
    await cleanup();
  }
});

test("storeMountPath is the one resolver, and knows which prefix a store takes", async () => {
  // FR-004c. Composing `/Specs/${id}` by hand is what turns a mount change into
  // a scattered edit, and a missed site into a silent decoy write.
  const { dir, cleanup } = useTestDataDir("project-mount-resolver");
  try {
    registerProject(dir, "fpsoffice");
    const stores = await listStores();
    const project = stores.find((s) => s.id === "fpsoffice")!;

    expect(storeMountPath(project)).toBe("/Projects/fpsoffice");
    // The project's SPECS are one offset below its mount — and the offset is the
    // recorded one, never derived from the symlinked root.
    expect(storeContentPath(project)).toBe("/Projects/fpsoffice/openspec");
  } finally {
    await cleanup();
  }
});

test("a project whose specs are at the repository root has ONE path, not a nested alias", async () => {
  // The edge case the first draft missed: `registerRepository` writes the
  // manifest at the repo root when no workflow is bound, so `repoOffset` is "".
  const { dir, cleanup } = useTestDataDir("project-mount-rootoffset");
  try {
    registerProject(dir, "rooted", "");
    const stores = await listStores();
    const project = stores.find((s) => s.id === "rooted")!;

    expect(project.repoOffset).toBe("");
    expect(storeMountPath(project)).toBe("/Projects/rooted");
    expect(storeContentPath(project)).toBe("/Projects/rooted");
  } finally {
    await cleanup();
  }
});

test("mounting a project never commits the user's uncommitted work", async () => {
  // FR-004e. The sweep's own comment says the scoping is what keeps it off "the
  // USER'S PROJECT"; mounting at the repo root removes the scoping.
  const { dir, cleanup } = useTestDataDir("project-mount-sweep");
  try {
    const repoRoot = registerProject(dir, "fpsoffice");
    const before = git(repoRoot, ["rev-parse", "HEAD"]);
    writeFileSync(join(repoRoot, "src", "wip.js"), "// the user's own unsaved edit\n");

    const mounts = await remountSpecStores();
    for (const m of mounts) await m.runStartupSweep();

    expect(git(repoRoot, ["rev-parse", "HEAD"]), "no commit was made in the user's repository").toBe(before);
    expect(git(repoRoot, ["status", "--porcelain"])).toContain("wip.js");
    expect(readFileSync(join(repoRoot, "src", "wip.js"), "utf8")).toBe("// the user's own unsaved edit\n");
  } finally {
    await cleanup();
  }
});

test("deregistering a project removes BOTH of its mounts", async () => {
  // FR-004f. A mount left resolvable reads as still registered — and for the
  // retired prefix it would go on refusing a path that no longer has a
  // replacement to name.
  const { dir, cleanup } = useTestDataDir("project-mount-deregister");
  try {
    registerProject(dir, "fpsoffice");
    await remountSpecStores();
    expect((await vfs.list("/Projects/fpsoffice")).length).toBeGreaterThan(0);

    const { deregisterRepository } = await import("../../src/lib/specs/repositories");
    await deregisterRepository("fpsoffice", "forget");

    await expect(vfs.list("/Projects/fpsoffice")).rejects.toThrow();
    // And the retired-prefix refusal is gone too: with nothing registered there
    // is no replacement path to point at.
    const specsEntries = await vfs.list("/Specs").catch((err: NodeJS.ErrnoException) => {
      // No `/Specs` directory at all is the ordinary state here (nothing BOS
      // owns was seeded in this fixture) and answers the question. Anything else
      // means the listing could not be read, which is not the same as "the
      // project is gone from it".
      if (err.code === "ENOENT") return [];
      throw err;
    });
    expect(specsEntries.map((e) => e.name)).not.toContain("fpsoffice");
  } finally {
    await cleanup();
  }
});
