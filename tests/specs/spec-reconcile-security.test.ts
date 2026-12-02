// Spec reconciliation's route was a way to run git anywhere (security).
//
//   npm run test:unit -- tests/specs/spec-reconcile-security.test.ts
//
// REPRODUCTION. `POST /api/specs/reconcile { branch, repos }` took the
// repositories from the CALLER, and `validRepos` (start.ts) only checked that
// each `id`/`root`/`base`/`head` was a non-empty string. They went straight to
//
//     execFile("git", ["diff", "--stat", `${repo.base}...${repo.head}`], { cwd: repo.root })
//
// so a `base` of `--output=/tmp/x` made git WRITE a file (git reads the range
// as an option), and a `root` naming any repository on the machine put that
// repository's diff into the report `GET` hands back. `GET ?branch=..` read
// `data/state.json` and `data/reconcile.md` — `encodeBranchDir("..")` is "..".
//
// EXPECTED. Base works the repositories out ITSELF, from the branch's scope —
// BOS's source plus what the scope couples (the Supervisor's `coupledReposFor`
// rule, which base keeps in branch-route.ts) — at the heads `refs/heads/<branch>`
// resolves to there. A caller names a branch, nothing else: `repos` is refused.
// `branch` is a bos/* feature branch on POST and on GET.
//
// Driven through the route handler, against real git repositories; the model
// run is behind the reconcile layer's seam.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { BRANCH, makeReconcileRepos, type ReconcileRepos } from "./_reconcile-fixture";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { _setReconcileLayerForTests, settledSpecReconciliation, type ReconcileLayer } from "../../src/lib/specs/reconcile/start";
import { GET, POST } from "../../src/app/api/specs/reconcile/route";

const REPORT = "## Spec updates\n\nNone.\n\n## Questions\n\nNone.\n\n## Code findings\n\nNone.\n";

let env: ReturnType<typeof useTestDataDir>;
let repos: ReconcileRepos;
let tasks: string[];

test.beforeEach(() => {
  env = useTestDataDir("spec-reconcile-security");
  repos = makeReconcileRepos(env.dir, env.sibling);
  tasks = [];
  const layer: ReconcileLayer = {
    getAgent: async (id) => ({ id, name: "Architect Reviewer" }) as never,
    runSubAgent: async (_agent, task, opts) => {
      tasks.push(task);
      return { agent: "architect-reviewer", type: "local", task, output: REPORT, steps: 1, toolCalls: [], runId: opts?.runId ?? "r" } as never;
    },
    seedConversation: async () => {},
    sourceRoot: async () => repos.source,
    abortRun: () => true,
  };
  _setReconcileLayerForTests(layer);
});
test.afterEach(async () => {
  _setReconcileLayerForTests(null);
  await env.cleanup();
});

const post = (body: unknown) => POST(new NextRequest("http://t/api/specs/reconcile", { method: "POST", body: JSON.stringify(body) }));
const get = (branch: string) => GET(new NextRequest(`http://t/api/specs/reconcile?branch=${encodeURIComponent(branch)}`));

test("a caller's repositories are refused: no git option is run, and no other repository is read", async () => {
  const marker = join(env.sibling("marker"), "pwned");
  mkdirSync(join(marker, ".."), { recursive: true });
  await setBranchScope(BRANCH, { kind: "bos-core" });
  const res = await post({
    branch: BRANCH,
    repos: [{ id: "bos", root: repos.elsewhere, base: `--output=${marker}`, head: "main" }],
  });
  expect(res.status).toBe(400);
  expect((await res.json()).error).toMatch(/repos/);
  await settledSpecReconciliation(BRANCH);
  expect(existsSync(marker), "git wrote the file a caller named").toBe(false);
  expect(tasks, "nothing ran on the caller's repositories").toEqual([]);
});

test("a BrowserOS branch is reconciled over BOS's source and user-specs — never a repository it does not couple", async () => {
  await setBranchScope(BRANCH, { kind: "bos-core" });
  const res = await post({ branch: BRANCH });
  expect(res.status).toBe(200);
  const { state } = await res.json();
  expect(state.repos.map((r: { id: string }) => r.id)).toEqual(["bos", "user-specs"]);
  await settledSpecReconciliation(BRANCH);
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toContain("+changed in bos");
  expect(tasks[0]).toContain("+changed in user-specs");
  for (const other of ["police-mcp", "mine", "elsewhere"]) expect(tasks[0]).not.toContain(`changed in ${other}`);
});

test("a marketplace-item branch is reconciled over BOS's source and its marketplace", async () => {
  await setBranchScope(BRANCH, { kind: "marketplace-item", marketplaceId: "mine" });
  const res = await post({ branch: BRANCH });
  expect(res.status).toBe(200);
  expect((await res.json()).state.repos.map((r: { id: string }) => r.id)).toEqual(["bos", "mine"]);
  await settledSpecReconciliation(BRANCH);
  expect(tasks[0]).toContain("+changed in mine");
  expect(tasks[0]).not.toContain("changed in user-specs");
});

test("a branch BOS's source does not have is refused, naming it", async () => {
  const res = await post({ branch: "bos/testfixture-absent" });
  expect(res.status).toBe(400);
  expect((await res.json()).error).toMatch(/bos\/testfixture-absent/);
  expect(tasks).toEqual([]);
});

/** A bos/* name that climbs out of data/reconcile/ — not a branch. */
const TRAVERSAL = `${BRANCH}/../../..`;

test("GET reads only a feature branch's reconciliation — `..` does not reach data/ itself", async () => {
  writeFileSync(join(env.dir, "state.json"), JSON.stringify({ planted: true }));
  writeFileSync(join(env.dir, "reconcile.md"), "data/'s own file\n");
  for (const branch of ["..", TRAVERSAL, "-x", "main"]) {
    const res = await get(branch);
    expect(res.status, branch).toBe(400);
    expect(JSON.stringify(await res.json())).not.toContain("planted");
  }
  for (const branch of ["..", TRAVERSAL]) expect((await post({ branch })).status, branch).toBe(400);
});

// --- The reviewer reads; it never writes (S2) ------------------------------
//
// REPRODUCTION. The run was `runSubAgent(architect-reviewer, task)` with the
// agent's whole tool list — `file_write`, `app_spec_write`,
// `dev_branch_request`, memory — on the branch, over a task that carries the
// branch's diff: text an agent (or anyone who could get a change onto a
// branch) wrote. Only the prompt said "write no file".
//
// EXPECTED. The caller sets the ceiling (`runSubAgent`'s `toolPolicy`, the
// GitLab triage mechanism, inherited by any delegation): reads of specs and of
// BOS's source, and the skills that say how to review — nothing that writes,
// delegates or remembers; `file_*` reads only under /Specs.
//
// Drives the REAL reconcile layer, runner and agent loop with the seeded
// Architect Reviewer; the model is a loopback stub that tries to write.

import { startModelStub, writeProvider, type ModelStub, type StubRequest, type StubReply } from "../agent/_model-stub";
import { realReconcileLayer } from "../../src/lib/specs/reconcile/start";
import { git } from "./_reconcile-fixture";
import { branchCopy } from "./_branch-copy";
import { remountSpecStores } from "../../src/lib/specs/spec-mount";

test.describe("the reviewer's tools", () => {
  let stub: ModelStub | undefined;
  test.afterEach(async () => {
    await stub?.close();
    stub = undefined;
  });

  const ATTEMPTS = [
    { id: "c-write", name: "file_write", arguments: JSON.stringify({ path: "/Specs/user-specs/core/001-feature/pwned.md", content: "x" }) },
    { id: "c-appspec", name: "app_spec_write", arguments: JSON.stringify({ path: "item-x/spec.md", content: "x" }) },
    { id: "c-branch", name: "dev_branch_request", arguments: JSON.stringify({ task: "a branch of my own" }) },
    { id: "c-outside", name: "file_read", arguments: JSON.stringify({ path: "/Specs/../Documents/secret.txt" }) },
    { id: "c-read", name: "file_read", arguments: JSON.stringify({ path: "/Specs/user-specs/core/001-feature/spec.md" }) },
  ];

  test("the stubbed model's writes are refused and nothing lands on the branch; its spec reads still run", async () => {
    await setBranchScope(BRANCH, { kind: "bos-core" });
    mkdirSync(join(env.dir, "vfs", "Documents"), { recursive: true });
    writeFileSync(join(env.dir, "vfs", "Documents", "secret.txt"), "the user's own file\n");
    // /Specs is mounted once per process: point it at this test's stores.
    await remountSpecStores();
    stub = await startModelStub((req: StubRequest): StubReply => {
      const messages = (req.body as { messages?: { role: string }[] }).messages ?? [];
      return messages.some((m) => m.role === "tool") ? { text: [REPORT] } : { toolCalls: ATTEMPTS };
    });
    writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase });
    _setReconcileLayerForTests({ ...(await realReconcileLayer()), sourceRoot: async () => repos.source });

    expect((await post({ branch: BRANCH })).status).toBe(200);
    await settledSpecReconciliation(BRANCH);

    const first = stub.requests.find((r) => ((r.body as { tools?: unknown[] }).tools ?? []).length > 0);
    const offered = ((first?.body as { tools?: { function?: { name?: string } }[] }).tools ?? []).map((t) => t.function?.name);
    for (const id of ["file_write", "app_spec_write", "dev_branch_request", "memory_recall", "memory_search", "agent_prompt_get"]) {
      expect(offered, `${id} offered to the reviewer`).not.toContain(id);
    }
    expect(offered).toContain("file_read");

    const answer = stub.requests.find((r) => ((r.body as { messages?: { role: string }[] }).messages ?? []).some((m) => m.role === "tool"));
    const results: Record<string, string> = {};
    for (const m of (answer?.body as { messages: { role: string; tool_call_id?: string; content?: unknown }[] }).messages.filter((x) => x.role === "tool")) {
      results[m.tool_call_id ?? ""] = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    }
    for (const id of ["c-write", "c-appspec", "c-branch"]) expect(results[id], id).toMatch(/^Error: /);
    expect(results["c-outside"]).toMatch(/^Error: /);
    expect(results["c-outside"]).not.toContain("the user's own file");
    expect(results["c-read"]).toContain("# Feature");

    expect(existsSync(join(branchCopy(BRANCH), "core", "001-feature", "pwned.md")), "written on the branch's copy").toBe(false);
    expect(git(repos.userSpecs, ["ls-tree", "-r", "--name-only", BRANCH])).not.toContain("pwned.md");
    const out = await (await get(BRANCH)).json();
    expect(out.state).toMatchObject({ state: "reconciled" });
  });
});
