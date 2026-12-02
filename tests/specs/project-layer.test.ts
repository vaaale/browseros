// Unit tests for the Project layer (033-project-layer): a mandatory grouping
// folder inserted between a directory-scanned store and its features, with
// arbitrary plain sub-folders allowed below a project and per-project feature
// numbering. Covers the recursive walk in pipeline.ts, the migration that
// wraps pre-existing flat content into a default project, and — critically —
// that none of this disturbs the separate item-owned-store code path.
//   npm run test:unit -- tests/specs/project-layer.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { execFileSync } from "child_process";
import { useTestDataDir } from "../services/_test-env";
import { specsRoot } from "../../src/os/specs-dir";
import { ensureStores } from "../../src/lib/specs/seed";
import { listProjects, createProject } from "../../src/lib/specs/projects";
import { specTree, listSpecifications, getSpecification, nextFeatureId } from "../../src/lib/specs/pipeline";
import * as specfs from "../../src/lib/dev/spec-fs";
import { branchCopy } from "./_branch-copy";

// Creating a folder is a WRITE like any other now: the `project.json`
// exemption from the feature-branch rule is gone (spec-fs.ts prepareWrite),
// because it let a folder land on a user repository's default branch and
// then refused every attempt to put anything in it.
const BR = { branch: "bos/testfixture-project-layer" };

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Commit `files` straight onto user-specs' BASE checkout — a fixture, as
 *  e2e's are (testing.md: "No API writes a store's base"). Every spec-fs write
 *  rides a feature branch and lands on it, never on base; these tests are about
 *  how base's layout is DISCOVERED, so they lay base out by hand. */
function onBase(files: Record<string, string>): void {
  const root = join(specsRoot(), "user-specs");
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  git(root, ["add", "-A"]);
  git(root, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "fixture"]);
}

/** Lays out a store the way it looked BEFORE the Project layer existed: a
 *  git repo with a spec-store.json and a flat NNN-feature dir directly at the
 *  root, no project.json anywhere — exactly what a real deployment's
 *  pre-migration state would be. */
function layOutLegacyFlatStore(root: string, storeId: string, manifest: object, legacyFeatureId: string): string {
  const dir = join(root, storeId);
  mkdirSync(join(dir, legacyFeatureId), { recursive: true });
  writeFileSync(join(dir, "spec-store.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(join(dir, legacyFeatureId, "spec.md"), `# Legacy feature ${legacyFeatureId}\n`);
  git(dir, ["init", "-q"]);
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "legacy layout"]);
  return dir;
}

test("migration wraps pre-existing flat content into one default project, idempotently", async () => {
  const { cleanup } = useTestDataDir("project-layer-migration");
  try {
    const root = specsRoot();
    mkdirSync(root, { recursive: true });
    layOutLegacyFlatStore(
      root,
      "user-specs",
      { label: "User specs", owner: "user", writable: true, requiresPromote: false },
      "002-legacy-feature",
    );

    await ensureStores();

    const projects = await listProjects("user-specs");
    expect(projects.map((p) => p.id)).toEqual(["user"]);
    expect(projects[0].label).toBe("User");

    const specs = await listSpecifications();
    const legacy = specs.find((s) => s.path === "user-specs/user/002-legacy-feature");
    expect(legacy).toBeTruthy();
    expect(legacy?.phases.find((p) => p.id === "specify")?.state).toBe("done");

    // Store-root siblings (spec-store.json) are untouched, not swept into the project.
    const untouched = specs.find((s) => s.path === "user-specs/spec-store.json");
    expect(untouched).toBeFalsy();

    // Re-running is a no-op: nothing left at top level to move, same result.
    await ensureStores();
    const projectsAgain = await listProjects("user-specs");
    expect(projectsAgain.map((p) => p.id)).toEqual(["user"]);
    const specsAgain = await listSpecifications();
    expect(specsAgain.filter((s) => s.store === "user-specs")).toHaveLength(1);
  } finally {
    await cleanup();
  }
});

test("migration is a no-op once a store has been manually reorganized into differently-named Projects", async () => {
  // Regression: migrateToDefaultProject() originally decided "needs migration"
  // purely from "is there a top-level entry not literally named bos/user" —
  // so a REAL reorganization (renaming/splitting the default project into
  // e.g. "core-platform" + "assistant") looked identical to "never migrated"
  // and got silently re-wrapped into a fresh "user" dir on the next server
  // start, undoing the reorganization.
  const { cleanup } = useTestDataDir("project-layer-migration-reorg");
  try {
    const root = specsRoot();
    mkdirSync(root, { recursive: true });
    layOutLegacyFlatStore(
      root,
      "user-specs",
      { label: "User specs", owner: "user", writable: true, requiresPromote: false },
      "002-legacy-feature",
    );

    await ensureStores(); // first boot: wraps everything into the default "user" project
    expect((await listProjects("user-specs")).map((p) => p.id)).toEqual(["user"]);

    // Simulate a manual reorganization: rename "user" to two differently-named
    // projects, moving the one feature into "assistant".
    const storeDir = join(root, "user-specs");
    const { renameSync } = await import("fs");
    renameSync(join(storeDir, "user"), join(storeDir, "assistant"));
    mkdirSync(join(storeDir, "core-platform"), { recursive: true });
    writeFileSync(join(storeDir, "core-platform", "project.json"), JSON.stringify({ label: "Core Platform" }));

    await ensureStores(); // must NOT re-wrap "assistant"/"core-platform" into a new "user"
    const projects = await listProjects("user-specs");
    expect(projects.map((p) => p.id).sort()).toEqual(["assistant", "core-platform"]);

    const specs = await listSpecifications();
    expect(specs.find((s) => s.path === "user-specs/assistant/002-legacy-feature")).toBeTruthy();
    expect(specs.find((s) => s.path === "user-specs/user/002-legacy-feature")).toBeFalsy();
  } finally {
    await cleanup();
  }
});

test("per-project feature numbering: the same NNN-slug can recur across two projects without collision", async () => {
  const { cleanup } = useTestDataDir("project-layer-numbering");
  try {
    await ensureStores(); // fresh, empty system/user stores — nothing to migrate

    onBase({ "alpha/project.json": '{ "label": "Alpha" }\n', "beta/project.json": '{ "label": "Beta" }\n' });

    const alphaId = await nextFeatureId("Foo", "user-specs/alpha");
    expect(alphaId).toBe("user-specs/alpha/001-foo");
    onBase({ [`${alphaId.slice("user-specs/".length)}/spec.md`]: "# Foo (alpha)\n" });

    const betaId = await nextFeatureId("Foo", "user-specs/beta");
    // Per-project scoping: beta's own scan sees no existing features, so it
    // also gets 001 — a store-wide scan would have bumped this to 002.
    expect(betaId).toBe("user-specs/beta/001-foo");
    onBase({ [`${betaId.slice("user-specs/".length)}/spec.md`]: "# Foo (beta)\n" });

    const specs = await listSpecifications();
    const paths = specs.filter((s) => s.store === "user-specs").map((s) => s.path).sort();
    expect(paths).toEqual(["user-specs/alpha/001-foo", "user-specs/beta/001-foo"]);

    const direct = await getSpecification("user-specs/beta/001-foo");
    expect(direct?.title).toBe("Foo (beta)");
  } finally {
    await cleanup();
  }
});

test("recursive walk: a feature nested under an arbitrary plain sub-folder is discovered by spec.md presence, not depth", async () => {
  const { cleanup } = useTestDataDir("project-layer-nesting");
  try {
    await ensureStores();
    onBase({
      "assistant-app/project.json": '{ "label": "Assistant App" }\n',
      "assistant-app/agent-loop/003-compaction/spec.md": "# Compaction\n",
    });

    const specs = await listSpecifications();
    const nested = specs.find((s) => s.path === "user-specs/assistant-app/agent-loop/003-compaction");
    expect(nested).toBeTruthy();
    expect(nested?.title).toBe("Compaction");

    const tree = await specTree();
    const group = tree.find((g) => g.path === "user-specs");
    const project = group?.children?.find((c) => c.type === "project");
    expect(project?.label).toBe("Assistant App");
    const dir = project?.children?.find((c) => c.type === "dir");
    expect(dir?.name).toBe("agent-loop");
    const feature = dir?.children?.find((c) => c.type === "feature");
    expect(feature?.path).toBe("user-specs/assistant-app/agent-loop/003-compaction");
    expect(feature?.children?.map((c) => c.name)).toContain("spec.md");
  } finally {
    await cleanup();
  }
});

test("project.json is hidden from directory listings, same as spec-store.json", async () => {
  const { cleanup } = useTestDataDir("project-layer-hidden-manifest");
  try {
    await ensureStores();
    await createProject("user-specs", "Alpha", undefined, BR);
    // Listed on the branch it was created on — where project.json IS.
    expect(existsSync(join(branchCopy(BR.branch), "alpha", "project.json"))).toBe(true);
    const entries = await specfs.listDir("user-specs/alpha", BR);
    expect(entries.map((e) => e.name)).not.toContain("project.json");
  } finally {
    await cleanup();
  }
});
