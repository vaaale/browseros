// Spec reconciliation, reporting (093).
//
//   npm run test:unit -- tests/specs/spec-reconcile.test.ts
//
// Flow-back has two directions (plan §12): code against spec is upstream's
// converge; spec against code — does a branch do something no spec describes,
// or that a spec now contradicts? — is BOS's, and nothing did it: a branch
// could reach `main` with code its specs do not describe. Building a preview
// now starts a reconciliation on base: the Architect Reviewer compares the
// branch's changes with its specs and reports. Reporting only: nothing is
// applied, nothing is held (that is step 4).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { parseReport } from "../../src/lib/specs/reconcile/report";

const REPORT = `# Spec reconciliation

## Spec updates

### [agreed] item-blocks/002-scores/spec.md — scores per player
The plan decided per player.

### [needs you] item-blocks/001-blocks/spec.md — pause on blur
No spec says so.

## Questions

### Ties ordered by time?
Intent or defect?

## Code findings

### SC-002: scores do not survive a reload
Kept in memory only.
`;

test("the report's shape is code: three sections, a finding per heading, agreed or needing the user", () => {
  expect(parseReport(REPORT)).toEqual({ ok: true, counts: { specUpdates: 2, agreed: 1, questions: 1, codeFindings: 1 } });
});

test("a reconciled branch says so with empty sections", () => {
  expect(parseReport("# Spec reconciliation\n\n## Spec updates\n\nNone.\n\n## Questions\n\nNone.\n\n## Code findings\n\nNone.\n")).toEqual({
    ok: true,
    counts: { specUpdates: 0, agreed: 0, questions: 0, codeFindings: 0 },
  });
});

test("a reply that is not the report is refused, saying why", () => {
  const r = parseReport("I looked at the branch and it seems fine.");
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.error).toMatch(/did not follow the format/);
});

test("an incomplete report cannot approve a promotion", () => {
  const result = parseReport("## Spec updates\n\nNone.\n");
  expect(result).toEqual({ ok: false, error: expect.stringContaining("Questions") });
});

test("a report must explicitly say there are no findings in each empty section", () => {
  const result = parseReport("## Spec updates\nNone.\n## Questions\nUnresolved: which behavior is intended?\n## Code findings\nNone.\n");
  expect(result).toEqual({ ok: false, error: expect.stringContaining("Questions") });
});

// --- Starting a run, and its outcome (T002) --------------------------------
//
// Through the route (the Supervisor's notice and the bar's Reconcile again
// both POST it), with the run behind its seam: no model call. The repositories
// are real (./_reconcile-fixture.ts): base works them out from the branch's
// scope, at the heads `refs/heads/<branch>` names in each.

import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { BRANCH, commitOnBranch, git, makeReconcileRepos, type ReconcileRepos } from "./_reconcile-fixture";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { _setReconcileLayerForTests, settledSpecReconciliation, type ReconcileLayer } from "../../src/lib/specs/reconcile/start";
import { GET, POST } from "../../src/app/api/specs/reconcile/route";

let env: ReturnType<typeof useTestDataDir>;
let repos: ReconcileRepos;
let calls: Array<{ task: string; conversationId?: string; runId?: string }>;
let seeded: Array<{ conversationId: string; branch: string }>;
let aborted: string[];
let reply: () => Promise<{ output: string; error?: string }>;

test.beforeEach(async () => {
  env = useTestDataDir("spec-reconcile");
  repos = makeReconcileRepos(env.dir, env.sibling);
  await setBranchScope(BRANCH, { kind: "bos-core" });
  calls = [];
  seeded = [];
  aborted = [];
  reply = async () => ({ output: REPORT });
  const layer: ReconcileLayer = {
    getAgent: async (id) => ({ id, name: "Architect Reviewer" }) as never,
    runSubAgent: async (_agent, task, opts) => {
      calls.push({ task, conversationId: opts?.conversationId, runId: opts?.runId });
      const r = await reply();
      return { agent: "architect-reviewer", type: "local", task, output: r.output, steps: 1, toolCalls: [], runId: opts?.runId ?? "r", ...(r.error ? { error: r.error } : {}) } as never;
    },
    seedConversation: async (conversationId, _agentId, _task, branch) => {
      seeded.push({ conversationId, branch });
    },
    sourceRoot: async () => repos.source,
    abortRun: (runId) => {
      aborted.push(runId);
      return true;
    },
  };
  _setReconcileLayerForTests(layer);
});
test.afterEach(async () => {
  _setReconcileLayerForTests(null);
  await env.cleanup();
});

const post = (body: unknown) => POST(new NextRequest("http://t/api/specs/reconcile", { method: "POST", body: JSON.stringify(body) }));
const get = async (branch = BRANCH) => (await GET(new NextRequest(`http://t/api/specs/reconcile?branch=${encodeURIComponent(branch)}`))).json();

test("a build's notice starts the Architect Reviewer on the branch's diff, and its report is kept with its counts", async () => {
  const res = await post({ branch: BRANCH });
  expect(res.status).toBe(200);
  expect((await res.json()).state.state).toBe("reconciling");
  await settledSpecReconciliation(BRANCH);
  expect(calls).toHaveLength(1);
  expect(calls[0].task).toContain("+changed in bos");
  expect(calls[0].task).toContain("+changed in user-specs");
  // The reviewer reads the BRANCH's specs: its conversation is on the branch.
  expect(seeded).toEqual([{ conversationId: calls[0].conversationId, branch: BRANCH }]);
  const out = await get();
  expect(out.state).toMatchObject({ branch: BRANCH, state: "reconciled", counts: { specUpdates: 2, agreed: 1, questions: 1, codeFindings: 1 } });
  expect(out.state.repos[0]).toEqual({ id: "bos", root: repos.source, base: "main", baseCommit: git(repos.source, ["rev-parse", "HEAD"]), head: expect.stringMatching(/^[0-9a-f]{40}$/) });
  expect(out.report).toBe(REPORT);
});

test("the same heads are the same run: a rebuild starts nothing; Reconcile again does", async () => {
  await post({ branch: BRANCH });
  await settledSpecReconciliation(BRANCH);
  await post({ branch: BRANCH });
  await settledSpecReconciliation(BRANCH);
  expect(calls).toHaveLength(1);
  await post({ branch: BRANCH, force: true });
  await settledSpecReconciliation(BRANCH);
  expect(calls).toHaveLength(2);
});

test("moving the base of a coupled store invalidates a report even when all feature heads match", async () => {
  await post({ branch: BRANCH });
  await settledSpecReconciliation(BRANCH);
  const first = (await get()).state;
  git(repos.userSpecs, ["commit", "--allow-empty", "-m", "base advanced"]);
  await post({ branch: BRANCH });
  await settledSpecReconciliation(BRANCH);
  const second = (await get()).state;
  expect(calls).toHaveLength(2);
  expect(second.key).not.toBe(first.key);
  expect(second.repos.map((repo: { head: string }) => repo.head)).toEqual(first.repos.map((repo: { head: string }) => repo.head));
});

test("an oversized diff fails the review instead of letting a summary count as approval", async () => {
  commitOnBranch(repos.source, "bos", "x".repeat(125_000));
  await post({ branch: BRANCH });
  await settledSpecReconciliation(BRANCH);
  expect((await get()).state).toMatchObject({ state: "failed", error: expect.stringContaining("too large") });
  expect(calls).toHaveLength(0);
});

test("a newer head supersedes a running one: it is aborted, and its late answer is not kept", async () => {
  let release!: () => void;
  let started!: () => void;
  const first = new Promise<void>((r) => (release = r));
  const running = new Promise<void>((r) => (started = r));
  reply = async () => {
    started();
    await first;
    return { output: "## Questions\n\n### stale\n" };
  };
  await post({ branch: BRANCH });
  await running;
  reply = async () => ({ output: REPORT });
  commitOnBranch(repos.source, "bos", "a newer change in bos");
  await post({ branch: BRANCH });
  expect(aborted).toEqual([calls[0].runId]);
  release();
  await settledSpecReconciliation(BRANCH);
  expect((await get()).state.counts.questions).toBe(1);
  expect((await get()).report).toBe(REPORT);
});

test("a reply that is not the report, or a run that fails, is a failed reconciliation saying why", async () => {
  reply = async () => ({ output: "Looks fine to me." });
  await post({ branch: BRANCH });
  await settledSpecReconciliation(BRANCH);
  let out = await get();
  expect(out.state).toMatchObject({ state: "failed" });
  expect(out.state.error).toMatch(/did not follow the format/);
  expect(out.report, "the reply is kept, to be read").toBe("Looks fine to me.");

  reply = async () => ({ output: "", error: "the model provider refused the request (401)" });
  await post({ branch: BRANCH, force: true });
  await settledSpecReconciliation(BRANCH);
  out = await get();
  expect(out.state).toMatchObject({ state: "failed", error: "the model provider refused the request (401)" });
});

test("only a bos/* branch is reconciled, and a branch never reconciled says so", async () => {
  expect((await post({ branch: "prj/testfixture-x" })).status).toBe(400);
  expect(await get("bos/testfixture-never")).toEqual({ state: null });
});
