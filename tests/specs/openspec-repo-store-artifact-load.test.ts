// Reproduction — Build Studio: `Could not load "fpsoffice/changes/playable-core/proposal.md".`
//
// A repository registered with BOS (050) is a spec store whose content root is a
// SUBDIRECTORY of its git repo — `<repo>/openspec` for a store bound to the
// OpenSpec method, reached from the specs root by SYMLINK. The OpenSpec agent
// wrote a change proposal, `file_read` read it straight back, and Build Studio
// then could not load it at all.
//
// Three defects, each on its own axis, all invisible to the suite because every
// existing fixture uses a store that IS its own repo (`repoOffset === ""`):
//
//   1. `/Specs` mounted exactly TWO hardcoded SpecFS backends — `user-specs` and
//      `bos-system-specs` (spec-mount.ts). Every other store had no mount, so
//      `file_write "/Specs/fpsoffice/…"` fell through to the plain VFS directory
//      and silently built a DECOY tree under `data/vfs/Specs/fpsoffice/`. It read
//      back perfectly, because it was reading its own decoy. Build Studio reads
//      the real store through `lib/dev/spec-fs.ts` and saw nothing.
//
//   2. `storeRepoRelative()` derived the store's path within its repo as
//      `path.relative(repoRoot, root)` — for a SYMLINKED store `root` is the link
//      and `repoRoot` the real path, so it walks out of the data dir and back
//      (`../../specs/fpsoffice/…`). `readFileAt()` (a draft-branch open) and the
//      history route both feed that to `git show`/`git log`. `repoOffset` is
//      recorded at discovery for exactly this reason; this one call site never
//      used it.
//
//   3. `draftChangedFiles()` returned REPO-relative paths (`git diff` ignores the
//      cwd prefix) while `listAllBranchFiles()` returned STORE-relative ones
//      (`git ls-tree` does not). `touchedFeaturesOnBranch` intersects the two, so
//      for an offset store the intersection is always empty and the draft-branch
//      overlay grafts nothing — the change never appears in the sidebar to click.
//
// NOT the cause, despite looking like it: the leaf marker (`proposal.md`),
// un-numbered change names, and sections at the store root are all already
// driven by the descriptor — see openspec-pack.test.ts, which passes.
//
//   npm run test:unit -- tests/specs/openspec-repo-store-artifact-load.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdirSync, writeFileSync, symlinkSync, existsSync, readFileSync } from "fs";
import { execFileSync } from "child_process";
import { useTestDataDir } from "../services/_test-env";
import { specsRoot } from "../../src/os/specs-dir";
import { listStores } from "../../src/lib/specs/stores";
import { storeRepoRelative, readFileAt } from "../../src/lib/dev/spec-fs";
import { draftChangedFiles, listAllBranchFiles } from "../../src/lib/specs/store-git";
import { registerMethod, __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { loadBuiltinDescriptor } from "../../src/lib/specs/method/builtin-pack";
import { specTree } from "../../src/lib/specs/pipeline";
import type { MethodDescriptor } from "../../src/lib/specs/method/types";
import type { SpecTreeNode } from "../../src/lib/specs/types";

const STORE_ID = "fpsoffice";
const CHANGE = "changes/playable-core";
const PROPOSAL = `${CHANGE}/proposal.md`;
const BODY = "# Playable core — the office vertical slice\n\n## Why\n\nA greenfield FPS arena.\n";
const FIXTURE_BRANCH = "bos/testfixture-openspec-load";
/** The registered repository's own branch (053: `prj/*`, scoped to it). */
const PROJECT_BRANCH = "prj/testfixture-openspec-load";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
}

/** A registered repository exactly as `registerRepository()` leaves one: a git
 *  repo with its own content, the store manifest inside the method's declared
 *  `storeRoot`, and a symlink from the specs root to that SUBDIRECTORY. */
function layOutRepositoryStore(dir: string): { repo: string; storeRoot: string } {
  const repo = join(dir, "repositories", STORE_ID);
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q"]);
  writeFileSync(join(repo, "README.md"), "# fpsoffice\n");
  const storeRoot = join(repo, "openspec");
  mkdirSync(storeRoot, { recursive: true });
  writeFileSync(
    join(storeRoot, "spec-store.json"),
    JSON.stringify({ label: STORE_ID, owner: "user", writable: true, requiresPromote: false, kind: "arbitrary", workflow: "openspec:openspec" }, null, 2),
  );
  writeFileSync(join(storeRoot, "config.yaml"), "schema: spec-driven\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "Register with BrowserOS"]);

  mkdirSync(specsRoot(), { recursive: true });
  symlinkSync(storeRoot, join(specsRoot(), STORE_ID), "dir");
  return { repo, storeRoot };
}

/** Write the proposal on a draft branch, leaving the default branch untouched —
 *  the state after an agent has written a change but nothing has promoted. */
function writeProposalOnBranch(repo: string): void {
  const base = git(repo, ["symbolic-ref", "--short", "HEAD"]);
  git(repo, ["checkout", "-q", "-b", FIXTURE_BRANCH]);
  const target = join(repo, "openspec", CHANGE);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "proposal.md"), BODY);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "proposal"]);
  git(repo, ["checkout", "-q", base]);
}

// ---------------------------------------------------------------------------
// 1 — the decoy: a registered repository must be a real mount, and the path it
//     used to answer on must REFUSE rather than fall through
//
// 053 moved that mount from `/Specs/<id>` to `/Projects/<id>`, rooted at the
// repository rather than at the spec folder inside it — the subdirectory-vs-root
// confusion in defect 2 below is the same one that, at the agent layer, put an
// entire game outside any git repository. The decoy is still the thing being
// guarded against; what changed is which path is the real one.
// ---------------------------------------------------------------------------

test("a repository is mounted at /Projects/<id>, and reads come from the STORE", async () => {
  const { dir, cleanup } = useTestDataDir("openspec-store-mount");
  const { unregisterMount } = await import("../../src/os/vfs");
  try {
    const { storeRoot } = layOutRepositoryStore(dir);
    // Committed content in the store, at the method's own layout.
    mkdirSync(join(storeRoot, CHANGE), { recursive: true });
    writeFileSync(join(storeRoot, CHANGE, "proposal.md"), BODY);

    const { remountSpecStores } = await import("../../src/lib/specs/spec-mount");
    await remountSpecStores();

    const vfs = await import("../../src/os/vfs");
    // The mount is the REPOSITORY, so the store's own content sits one declared
    // offset below it — `openspec/` here, visibly one directory among the source.
    const got = await vfs.readText(`/Projects/${STORE_ID}/openspec/${PROPOSAL}`);
    expect(got, "the VFS must read the real store, not a plain directory under data/vfs").toBe(BODY);

    // And the retired path refuses BY NAME instead of silently resolving.
    await expect(vfs.readText(`/Specs/${STORE_ID}/${PROPOSAL}`)).rejects.toThrow(`/Projects/${STORE_ID}`);
  } finally {
    unregisterMount(`/Projects/${STORE_ID}`);
    unregisterMount(`/Specs/${STORE_ID}`);
    await cleanup();
  }
});

test("a /Projects write lands in the REPOSITORY, never in data/vfs", async () => {
  // The decoy is the whole defect: the write "succeeded", the read-back matched,
  // and nothing anywhere reported that the content had never reached the store.
  const { dir, cleanup } = useTestDataDir("openspec-store-write");
  const { unregisterMount } = await import("../../src/os/vfs");
  try {
    const { repo } = layOutRepositoryStore(dir);
    const { remountSpecStores } = await import("../../src/lib/specs/spec-mount");
    await remountSpecStores();

    const { withFeatureScope } = await import("../../src/lib/specs/feature-context");
    const vfs = await import("../../src/os/vfs");
    // A branch FOR this repository: a BrowserOS branch does not couple a
    // registered project (branch-route.ts — the Supervisor's own rule).
    const { setBranchScope } = await import("../../src/lib/specs/branch-scope");
    await setBranchScope(PROJECT_BRANCH, { kind: "repository", repoId: STORE_ID });
    await withFeatureScope({ branch: PROJECT_BRANCH }, async () => {
      await vfs.writeText(`/Projects/${STORE_ID}/openspec/${PROPOSAL}`, BODY);
    });

    expect(
      existsSync(join(dir, "vfs", "Projects", STORE_ID)),
      "a decoy directory under the plain VFS means the store was never mounted",
    ).toBe(false);
    expect(
      existsSync(join(dir, "vfs", "Specs", STORE_ID)),
      "and the retired prefix must refuse rather than create one of its own",
    ).toBe(false);

    // With no Supervisor, SpecFS self-provisions the branch worktree — and the
    // content must sit under the method's storeRoot INSIDE it. Landing at the
    // worktree root instead is the same off-by-one-directory the `repoOffset`
    // field exists to prevent, and it fails silently: right content, wrong place.
    const { encodeBranchDir } = await import("../../src/lib/specs/feature-id");
    const worktree = join(specsRoot(), ".worktrees", encodeBranchDir(PROJECT_BRANCH));
    expect(existsSync(join(worktree, "openspec", PROPOSAL)), "written inside <repo>/openspec").toBe(true);
    expect(readFileSync(join(worktree, "openspec", PROPOSAL), "utf8")).toBe(BODY);
    expect(existsSync(join(worktree, PROPOSAL)), "and NOT at the repository root").toBe(false);
    // The branch is the store's, not the user's source: `repo` itself is untouched.
    expect(existsSync(join(repo, "openspec", CHANGE)), "the base checkout stays clean").toBe(false);
  } finally {
    unregisterMount(`/Specs/${STORE_ID}`);
    await cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2 — storeRepoRelative: git addresses a path by REPO, via repoOffset
// ---------------------------------------------------------------------------

test("storeRepoRelative uses repoOffset, so a SYMLINKED offset store does not walk out of the data dir", async () => {
  const { dir, cleanup } = useTestDataDir("openspec-store-reporel");
  try {
    const { repo } = layOutRepositoryStore(dir);
    writeProposalOnBranch(repo);

    const store = (await listStores()).find((s) => s.id === STORE_ID)!;
    expect(store, "fixture precondition: the store is discovered").toBeDefined();
    expect(store.repoOffset, "fixture precondition: the store root is a subdirectory").toBe("openspec");
    expect(storeRepoRelative(store, PROPOSAL)).toBe(`openspec/${PROPOSAL}`);
    expect(storeRepoRelative(store, PROPOSAL).startsWith(".."), "must not escape the repo").toBe(false);

    // The product path: opening a draft-branch artifact in Build Studio.
    expect(await readFileAt(`${STORE_ID}/${PROPOSAL}`, FIXTURE_BRANCH)).toBe(BODY.trim());
  } finally {
    await cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3 — the draft overlay: one path vocabulary, STORE-relative
// ---------------------------------------------------------------------------

test("draftChangedFiles and listAllBranchFiles agree on STORE-relative paths for an offset store", async () => {
  const { dir, cleanup } = useTestDataDir("openspec-store-draftpaths");
  try {
    const { repo } = layOutRepositoryStore(dir);
    writeProposalOnBranch(repo);
    const store = (await listStores()).find((s) => s.id === STORE_ID)!;

    const changed = await draftChangedFiles(store.root, FIXTURE_BRANCH);
    const all = await listAllBranchFiles(store.root, FIXTURE_BRANCH);
    expect(changed, "a diff must not leak the repo prefix the ls-tree listing omits").toContain(PROPOSAL);
    expect(all).toContain(PROPOSAL);
    // The intersection touchedFeaturesOnBranch computes must be non-empty.
    expect(changed.every((p) => all.includes(p)), "both listings speak the same path vocabulary").toBe(true);
  } finally {
    await cleanup();
  }
});

/** OpenSpec's real shape, trimmed to what discovery needs (openspec-pack.test.ts
 *  carries the full descriptor and the phase semantics). */
const OPENSPEC: MethodDescriptor = {
  schemaVersion: 1,
  id: "openspec",
  label: "OpenSpec",
  version: "1.13.0",
  sections: [
    { rel: "changes", kind: "active", leafMarker: "proposal.md", numbering: "none" },
    { rel: "specs", kind: "truth", leafMarker: "spec.md", numbering: "none" },
    { rel: "changes/archive", kind: "archive", leafMarker: "proposal.md", numbering: "none", terminal: true },
  ],
  constitution: "config.yaml",
  constitutionRoot: "own",
  discrepancies: { rel: "discrepancies.md", roots: ["own"] },
  stateLabels: { done: "Done", pending: "Available", blocked: "Blocked", na: "—" },
  artifacts: [{ id: "proposal.md", generates: "proposal", requires: [] }],
  artifactOrder: ["proposal.md"],
  phases: [{ id: "proposal", label: "Proposal", requires: [], rules: [{ when: { kind: "nonEmpty", file: { rel: "proposal.md" } }, then: "done" }] }],
  templates: "templates",
  storeRoot: "openspec",
  agents: [],
  roles: {},
};

function flatten(nodes: SpecTreeNode[]): string[] {
  return nodes.flatMap((n) => [n.path, ...flatten(n.children ?? [])]);
}

test("a change written on a draft branch appears in the Build Studio tree for an offset store", async () => {
  const { dir, cleanup } = useTestDataDir("openspec-store-tree");
  try {
    __resetMethodsForTest();
    registerMethod(loadBuiltinDescriptor());
    registerMethod(OPENSPEC);
    const { repo } = layOutRepositoryStore(dir);
    writeProposalOnBranch(repo);

    const group = (await specTree()).find((g) => g.path === STORE_ID);
    expect(group, "the store renders as a group").toBeDefined();
    expect(flatten(group!.children ?? []), "the draft change must be clickable in the sidebar").toContain(
      `${STORE_ID}/${CHANGE}`,
    );
  } finally {
    __resetMethodsForTest();
    await cleanup();
  }
});
