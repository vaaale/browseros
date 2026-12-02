// 053 FR-007 — the feature-branch list tells the truth, grouped by repository.
//
// THE DEFECT. The list is assembled from `listFeatureBranches()` (real refs)
// MERGED WITH `listDeclaredFeatureBranches()`, which scans every conversation
// file and returns every `activeFeatureBranch` it finds — forever. Nothing
// clears that pointer when a branch is merged or discarded, so a branch deleted
// months ago is resurrected into the picker by the one conversation that still
// names it. A picker whose entries mostly do not exist is one a user stops
// reading, and the branch is what decides where every subsequent write lands.
//
// The fix is at the SOURCE, not in the reader (D6): filtering the list would
// leave the stale pointer in place and the next reader of it wrong.
//
// AND THE LIST IS FLAT. `prj/x` in one project and `prj/x` in another are
// unrelated branches in unrelated repositories; a flat alphabetical run cannot
// tell them apart, and that distinction decides which repository a write
// reaches.
//
//   npm run test:unit -- tests/specs/feature-branch-groups.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdirSync, writeFileSync } from "fs";
import { execFileSync } from "child_process";
import { useTestDataDir } from "../services/_test-env";
import { writeText } from "../../src/os/vfs";
import { featureBranchGroups } from "../../src/lib/agent/feature-branch-groups";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
}

/** A registered project with a real ref or two. */
function project(dataDir: string, id: string, branches: string[] = []): string {
  const repoRoot = join(dataDir, "repositories", id);
  const storeRoot = join(repoRoot, "openspec");
  mkdirSync(storeRoot, { recursive: true });
  git(repoRoot, ["init", "-q", "-b", "main"]);
  writeFileSync(join(storeRoot, "spec-store.json"), JSON.stringify({ label: `${id} label`, owner: "user", writable: true, kind: "arbitrary" }));
  git(repoRoot, ["add", "-A"]);
  git(repoRoot, ["commit", "-q", "-m", "init"]);
  for (const b of branches) git(repoRoot, ["branch", b]);
  const specs = join(dataDir, "specs");
  mkdirSync(specs, { recursive: true });
  execFileSync("ln", ["-s", storeRoot, join(specs, id)]);
  return repoRoot;
}

function groupFor(groups: { repoId: string; label: string; branches: string[] }[], repoId: string) {
  return groups.find((g) => g.repoId === repoId);
}

test("branches are grouped by the repository they belong to, each group named", async () => {
  const { dir, cleanup } = useTestDataDir("branch-groups-basic");
  try {
    project(dir, "fpsoffice", ["prj/testfixture-core"]);
    project(dir, "otherproj", ["prj/testfixture-two"]);

    const groups = await featureBranchGroups();

    expect(groupFor(groups, "fpsoffice")?.branches).toEqual(["prj/testfixture-core"]);
    expect(groupFor(groups, "otherproj")?.branches).toEqual(["prj/testfixture-two"]);
    // Named, so a user can tell which is which.
    expect(groupFor(groups, "fpsoffice")?.label).toBe("fpsoffice label");
  } finally {
    await cleanup();
  }
});

test("the SAME slug in two projects stays two distinct branches", async () => {
  // A flat list cannot express this, and conflating them would send a write to
  // the wrong user repository.
  const { dir, cleanup } = useTestDataDir("branch-groups-same-slug");
  try {
    project(dir, "alpha", ["prj/testfixture-core"]);
    project(dir, "beta", ["prj/testfixture-core"]);

    const groups = await featureBranchGroups();

    expect(groupFor(groups, "alpha")?.branches).toEqual(["prj/testfixture-core"]);
    expect(groupFor(groups, "beta")?.branches).toEqual(["prj/testfixture-core"]);
    expect(groupFor(groups, "alpha")).not.toBe(groupFor(groups, "beta"));
  } finally {
    await cleanup();
  }
});

test("a branch that no longer exists is ABSENT, even when a conversation still names it", async () => {
  // FR-007/FR-007a — the resurrection. The conversation pointer is the root
  // cause; this asserts the list does not carry a dead branch regardless.
  const { dir, cleanup } = useTestDataDir("branch-groups-stale");
  try {
    project(dir, "fpsoffice", ["prj/testfixture-core"]);
    const id = `c-${Math.random().toString(36).slice(2, 8)}`;
    await writeText(
      `/Documents/Chats/${id}.json`,
      JSON.stringify({ id, agentId: "build-studio", createdAt: 1, activeFeatureBranch: "prj/testfixture-gone", messages: [] }),
    );

    const groups = await featureBranchGroups();

    const all = groups.flatMap((g) => g.branches);
    expect(all).toContain("prj/testfixture-core");
    expect(all, "a project branch with no ref anywhere must not be listed").not.toContain("prj/testfixture-gone");
  } finally {
    await cleanup();
  }
});

test("a BrowserOS branch declared but not yet materialised is still offered", async () => {
  // FR-007b — the pending window is real for `bos/` and only for `bos/`: under
  // the Supervisor a BOS branch has no ref until a delegation provisions it, so
  // dropping declared names would make a just-activated branch unselectable
  // from a second conversation.
  const { dir, cleanup } = useTestDataDir("branch-groups-declared");
  try {
    project(dir, "fpsoffice");
    const id = `c-${Math.random().toString(36).slice(2, 8)}`;
    await writeText(
      `/Documents/Chats/${id}.json`,
      JSON.stringify({ id, agentId: "build-studio", createdAt: 1, activeFeatureBranch: "bos/testfixture-pending", messages: [] }),
    );

    const groups = await featureBranchGroups();

    const browserOS = groups.find((g) => g.repoId === "bos-src");
    expect(browserOS?.branches, "a declared BOS branch joins the BrowserOS group").toContain("bos/testfixture-pending");
  } finally {
    await cleanup();
  }
});

test("groups with no branches are omitted — the list shows what exists", async () => {
  const { dir, cleanup } = useTestDataDir("branch-groups-empty");
  try {
    project(dir, "fpsoffice");
    const groups = await featureBranchGroups();
    expect(groupFor(groups, "fpsoffice")).toBeUndefined();
  } finally {
    await cleanup();
  }
});

test("the API returns groups and no flat list", async () => {
  // D10: two shapes for one answer, with one of them stale, is this feature's
  // own bug. The flat field is removed rather than deprecated.
  const { dir, cleanup } = useTestDataDir("branch-groups-api");
  try {
    project(dir, "fpsoffice", ["prj/testfixture-core"]);
    const { GET } = await import("../../src/app/api/assistant/feature-branches/route");
    const body = (await (await GET()).json()) as { groups?: unknown[]; featureBranches?: unknown };

    expect(Array.isArray(body.groups)).toBe(true);
    expect(body.featureBranches, "the flat shape is gone, not kept alongside").toBeUndefined();
  } finally {
    await cleanup();
  }
});
