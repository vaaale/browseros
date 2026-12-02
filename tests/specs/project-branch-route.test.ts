// 053 FR-002/FR-006d — the feature-branch route, driven as the product drives it.
//
// REPRODUCTION, two defects, both silent:
//
//  1. POST computed the branch NAME before it resolved the SCOPE
//     (route.ts:36 vs :47-94), so there was no point at which the prefix could
//     follow from the scope. A `repository`-scoped branch came out `bos/*` and
//     every downstream consumer — coupling, reclamation, the toolbar, the
//     Supervisor's own guard — then treated a project's branch as BrowserOS's.
//     That is the whole of the observed incident, in one ordering.
//
//  2. PATCH ran `normalizeFeatureBranch(raw)`, which stripped only `^bos/` and
//     slugified the rest, so pointing a conversation at `prj/playable-core`
//     silently recorded `bos/prj-playable-core` — a different branch in a
//     different repository, with no error anywhere.
//
// Driven through the ROUTE, not through the helpers: three real defects in this
// subsystem survived tests that called the helper directly while the product
// called the route (AGENTS.md §1.1).
//
//   npm run test:unit -- tests/specs/project-branch-route.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { mkdirSync, writeFileSync, symlinkSync } from "fs";
import { execFileSync } from "child_process";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { POST, PATCH } from "../../src/app/api/assistant/feature-branches/route";
import { getBranchScope } from "../../src/lib/specs/branch-scope";
import { getConversationActiveFeatureBranch } from "../../src/lib/agent/conversations-server";
import { writeText } from "../../src/os/vfs";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A registered project, laid out exactly as `registerRepository` leaves one:
 *  a repo somewhere else, its store root inside it, and a SYMLINK into the
 *  specs root. The symlink is not incidental — every path in this subsystem is
 *  wrong if it is derived from the link instead of the real root. */
function registerProject(dataDir: string, id: string, offset = "openspec"): string {
  const repoRoot = join(dataDir, "repositories", id);
  const storeRoot = offset ? join(repoRoot, offset) : repoRoot;
  mkdirSync(storeRoot, { recursive: true });
  git(repoRoot, ["init", "-q", "-b", "main"]);
  writeFileSync(
    join(storeRoot, "spec-store.json"),
    JSON.stringify({ label: id, owner: "user", writable: true, requiresPromote: false, kind: "arbitrary" }, null, 2),
  );
  git(repoRoot, ["add", "-A"]);
  git(repoRoot, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "Register with BrowserOS"]);
  const specs = join(dataDir, "specs");
  mkdirSync(specs, { recursive: true });
  symlinkSync(storeRoot, join(specs, id), "dir");
  return repoRoot;
}

async function post(body: Record<string, unknown>) {
  // An unreachable Supervisor: `createFeatureBranch` throws the "Supervisor owns
  // git" guard (which the route treats as success, by design) and the workspace
  // call fails, so nothing is cut in any real checkout by this test.
  const prev = process.env.BOS_SUPERVISOR_URL;
  process.env.BOS_SUPERVISOR_URL = "http://127.0.0.1:65535";
  try {
    const res = await POST(
      new NextRequest("http://localhost/api/assistant/feature-branches", {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
      }),
    );
    return (await res.json()) as { ok?: boolean; branch?: string; error?: string; warning?: string };
  } finally {
    if (prev === undefined) delete process.env.BOS_SUPERVISOR_URL;
    else process.env.BOS_SUPERVISOR_URL = prev;
  }
}

async function patch(body: Record<string, unknown>) {
  const res = await PATCH(
    new NextRequest("http://localhost/api/assistant/feature-branches", {
      method: "PATCH",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    }),
  );
  return (await res.json()) as { ok?: boolean; branch?: string; error?: string };
}

test("a repository-scoped branch is named prj/, and records that exact name as its scope key", async () => {
  const { dir: dataDir, cleanup } = useTestDataDir("project-branch-route-prefix");
  try {
    registerProject(dataDir, "fpsoffice");

    const created = await post({ name: "testfixture core", scope: "repository", scopeId: "fpsoffice" });

    expect(created.ok).toBe(true);
    expect(created.branch).toBe("prj/testfixture-core");
    // The scope is keyed by the branch NAME. If the prefix were decided after
    // the name, or recorded under a different one, every reader of this file —
    // the Supervisor included — would look up a branch that does not exist.
    expect(await getBranchScope("prj/testfixture-core")).toEqual({ kind: "repository", repoId: "fpsoffice" });
  } finally {
    await cleanup();
  }
});

test("a bos-core branch is unchanged", async () => {
  const { cleanup } = useTestDataDir("project-branch-route-boscore");
  try {
    const created = await post({ name: "testfixture change", scope: "bos-core" });
    expect(created.branch).toBe("bos/testfixture-change");
    expect(await getBranchScope("bos/testfixture-change")).toEqual({ kind: "bos-core" });
  } finally {
    await cleanup();
  }
});

test("the SCOPE decides the prefix, not the name the caller typed", async () => {
  // There is no parameter with which to say "a prj/ branch for bos-core", and a
  // name must not become one (D1).
  const { dir: dataDir, cleanup } = useTestDataDir("project-branch-route-scope-wins");
  try {
    registerProject(dataDir, "fpsoffice");
    expect((await post({ name: "prj/testfixture-sneaky", scope: "bos-core" })).branch).toBe("bos/testfixture-sneaky");
    expect((await post({ name: "bos/testfixture-sneaky", scope: "repository", scopeId: "fpsoffice" })).branch).toBe("prj/testfixture-sneaky");
  } finally {
    await cleanup();
  }
});

test("PATCH records a project branch byte for byte instead of mangling it", async () => {
  const { cleanup } = useTestDataDir("project-branch-route-patch");
  try {
    const id = `c-${Math.random().toString(36).slice(2, 8)}`;
    await writeText(`/Documents/Chats/${id}.json`, JSON.stringify({ id, agentId: "build-studio", createdAt: 1, messages: [] }));

    const res = await patch({ conversationId: id, branch: "prj/testfixture-core" });

    expect(res.ok).toBe(true);
    expect(res.branch).toBe("prj/testfixture-core");
    // The field the whole delegation path reads to decide where a write lands.
    expect(await getConversationActiveFeatureBranch(id)).toBe("prj/testfixture-core");
  } finally {
    await cleanup();
  }
});

test("PATCH still normalises a bos branch and still refuses nonsense", async () => {
  const { cleanup } = useTestDataDir("project-branch-route-patch-bos");
  try {
    const id = `c-${Math.random().toString(36).slice(2, 8)}`;
    await writeText(`/Documents/Chats/${id}.json`, JSON.stringify({ id, agentId: "build-studio", createdAt: 1, messages: [] }));

    expect((await patch({ conversationId: id, branch: "Testfixture Change" })).branch).toBe("bos/testfixture-change");
    expect((await patch({ conversationId: id, branch: "!!!" })).ok).toBe(false);
  } finally {
    await cleanup();
  }
});

test("a repository scope naming no registered project is refused", async () => {
  // The scope decides which repository gets the branch; an unresolvable one
  // would create a prj/ branch nothing could ever mount. Unlike a marketplace
  // item (which may legitimately not exist yet), a project is registered BEFORE
  // work on it can start.
  const { cleanup } = useTestDataDir("project-branch-route-unknown");
  try {
    const res = await post({ name: "whatever", scope: "repository", scopeId: "not-a-project" });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("not-a-project");
  } finally {
    await cleanup();
  }
});
