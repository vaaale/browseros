import "server-only";
import { createHash } from "crypto";
import { logger } from "@/lib/logging/server-logger";
import { BRANCH_PREFIXES, isValidFeatureBranch } from "@/lib/agent/feature-branch";
import { encodeBranchDir } from "@/lib/specs/feature-id";
import type { Agent, AgentRunResult, SubAgentEvent } from "@/lib/agent/subagents/types";
import { parseReport, REPORT_SECTIONS, AGREED, NEEDS_YOU } from "./report";
import { ReconcileRefused, reconcileReposOf, repoDiff } from "./repos";
import { RECONCILE_TOOL_POLICY } from "./run-tools";
import type { RunToolPolicy } from "@/lib/assistant/tool-policy";
import {
  readReconcileState,
  writeReconcileReport,
  writeReconcileState,
  type ReconcileRepo,
  type ReconcileState,
} from "./store";

export { ReconcileRefused };

// Spec reconciliation (093): does a branch do something no spec describes, or
// that a spec now contradicts? Building a preview starts one, on base, beside
// the build (the Supervisor's notice); the Architect Reviewer compares the
// branch's changes with its specs and replies with the report. The Supervisor
// requires a clean report of the exact prepared commits before landing them.
//
// One run per branch and its base/feature commits (the key): a changed input
// supersedes a running review; Reconcile again forces a new one.
//
// The caller names a BRANCH and nothing else: base works out the repositories
// and their heads itself, from the branch's scope (repos.ts). A caller's own
// list is refused — it was a way to run git anywhere.

const COMPONENT = "specs.reconcile";
const AGENT = "architect-reviewer";
/** Never use a truncated diff to clear a review. */
const MAX_DIFF_CHARS = 120_000;

/** The seams a reconciliation reaches through — the model run among them, so a
 *  test runs one without a model. Same convention as the triage layer. */
export interface ReconcileLayer {
  getAgent: (id: string) => Promise<Agent | undefined>;
  runSubAgent: (
    agent: Agent,
    task: string,
    opts: { conversationId?: string; runId?: string; onEvent?: (e: SubAgentEvent) => void; toolPolicy?: RunToolPolicy },
  ) => Promise<AgentRunResult>;
  /** The reviewer's conversation, on the branch: its `/Specs` and `app_spec_*` reads are the branch's. */
  seedConversation: (conversationId: string, agentId: string, task: string, branch: string) => Promise<void>;
  /** BOS's source: its main checkout (`getSourceRepoRoot`). */
  sourceRoot: () => Promise<string>;
  abortRun: (runId: string) => boolean;
}

/** The layer BOS runs with. Exported so a test can replace one seam of it. */
export async function realReconcileLayer(): Promise<ReconcileLayer> {
  const [{ getAgent }, { runSubAgent }, { abortHeadlessRun }, convo, { getSourceRepoRoot }] = await Promise.all([
    import("@/lib/agent/subagents/store"),
    import("@/lib/agent/subagents/runner"),
    import("@/lib/agent/subagents/run-registry"),
    import("@/lib/assistant/conversation-store"),
    import("@/lib/gitops/filesystems"),
  ]);
  return {
    getAgent,
    runSubAgent,
    abortRun: abortHeadlessRun,
    seedConversation: async (conversationId, agentId, task, branch) => {
      await convo.saveConversationMessages(conversationId, agentId, [{ id: `m-${conversationId}-task`, role: "user", content: task }]);
      await convo.setConversationActiveFeatureBranch(conversationId, branch);
    },
    sourceRoot: getSourceRepoRoot,
  };
}

let layerImpl: () => Promise<ReconcileLayer> = realReconcileLayer;

/** Tests only. `null` restores the real layer. */
export function _setReconcileLayerForTests(override: ReconcileLayer | null): void {
  layerImpl = override ? async () => override : realReconcileLayer;
}

/** The run in flight per branch — what a newer head aborts. Per module
 *  instance (Next gives routes their own), so the abort only saves work; what is
 *  KEPT is decided by the state file every instance shares: a run whose `runId`
 *  is no longer the branch's discards its answer (`current`). */
const inFlight = new Map<string, { key: string; runId: string }>();
/** Every unfinished run per branch, superseded ones included: what a caller awaits. */
const pending = new Map<string, Set<Promise<void>>>();

/** Resolves when every run of the branch has finished — a superseded one's late
 *  answer included (it is then discarded, not kept). */
export async function settledSpecReconciliation(branch: string): Promise<void> {
  while (pending.get(branch)?.size) await Promise.all([...pending.get(branch)!]);
}

function keyOf(repos: ReconcileRepo[]): string {
  const revisions = repos.map((r) => JSON.stringify([r.id, r.root, r.base, r.baseCommit, r.head])).sort();
  return createHash("sha256").update(revisions.join("\n")).digest("hex").slice(0, 16);
}

/** Refuse a branch that is not a BrowserOS feature branch — before it names a
 *  directory under data/ or reaches git. */
export function assertReconcilableBranch(branch: string): void {
  if (!isValidFeatureBranch(branch, BRANCH_PREFIXES.bos)) {
    throw new ReconcileRefused(`"${branch}" is not a BrowserOS feature branch (bos/…): only those are reconciled — a project's branch has no preview.`);
  }
}

/** Start (or find) the reconciliation of `branch` at its current heads. */
export async function startSpecReconciliation(input: { branch: string; repos?: unknown; force?: boolean }): Promise<ReconcileState> {
  const branch = input.branch.trim();
  assertReconcilableBranch(branch);
  if (input.repos !== undefined) {
    throw new ReconcileRefused("repos is not accepted: base works out a branch's repositories from its scope. Name the branch only.");
  }
  const last = await readReconcileState(branch);
  const repos = await reconcileReposOf(branch, await (await layerImpl()).sourceRoot());
  const key = keyOf(repos);
  if (!input.force && last?.key === key && last.state !== "failed") return last;

  const prior = inFlight.get(branch);
  if (prior && prior.key !== key) layerAbort(prior.runId);

  const runId = `reconcile-${encodeBranchDir(branch)}-${key}-${Date.now()}`;
  const state: ReconcileState = { branch, key, repos, state: "reconciling", startedAt: Date.now(), runId };
  await writeReconcileState(state);
  const done = run(state).catch((err) => {
    // The run's own failure is recorded in its state (below); this is a failure
    // to RECORD it, which nothing else would surface.
    logger().error(COMPONENT, "a spec reconciliation could not record its outcome", { branch, error: (err as Error).message });
  });
  inFlight.set(branch, { key, runId });
  const runs = pending.get(branch) ?? new Set<Promise<void>>();
  pending.set(branch, runs);
  runs.add(done);
  void done.then(() => {
    runs.delete(done);
    // A finished run is no longer in flight: nothing later aborts it.
    if (inFlight.get(branch)?.runId === runId) inFlight.delete(branch);
  });
  return state;
}

function layerAbort(runId: string): void {
  void layerImpl().then((l) => l.abortRun(runId));
}

/** Is `state` still the branch's current run? A superseded run's late answer is not kept. */
async function current(state: ReconcileState): Promise<boolean> {
  return (await readReconcileState(state.branch))?.runId === state.runId;
}

async function finish(state: ReconcileState, patch: Partial<ReconcileState>, report?: string): Promise<void> {
  if (!(await current(state))) return;
  if (report !== undefined) await writeReconcileReport(state.branch, report);
  await writeReconcileState({ ...state, ...patch, finishedAt: Date.now() });
}

async function run(state: ReconcileState): Promise<void> {
  const layer = await layerImpl();
  try {
    const agent = await layer.getAgent(AGENT);
    if (!agent) throw new Error(`the ${AGENT} agent is not installed`);
    const task = await taskFor(state);
    const conversationId = `reconcile-${encodeBranchDir(state.branch)}`;
    await layer.seedConversation(conversationId, agent.id, task, state.branch);
    // Read-only, by the caller (run-tools.ts): the task carries the branch's diff.
    const result = await layer.runSubAgent(agent, task, { conversationId, runId: state.runId, toolPolicy: RECONCILE_TOOL_POLICY });
    if (result.error) return finish(state, { state: "failed", error: result.error });
    const parsed = parseReport(result.output);
    if (!parsed.ok) return finish(state, { state: "failed", error: parsed.error }, result.output);
    await finish(state, { state: "reconciled", counts: parsed.counts }, result.output);
  } catch (err) {
    logger().warn(COMPONENT, "a spec reconciliation failed", { branch: state.branch, error: (err as Error).message });
    await finish(state, { state: "failed", error: (err as Error).message });
  }
}

/** The branch's changes, each repository's, within MAX_DIFF_CHARS. */
async function changes(repos: ReconcileRepo[]): Promise<string> {
  const parts: string[] = [];
  let left = MAX_DIFF_CHARS;
  for (const repo of repos) {
    const diff = await repoDiff(repo);
    const head = `### ${repo.id} (${repo.baseCommit}...${repo.head})\n`;
    if (diff.length > left) throw new Error(`The diff is too large to review in full (${repo.id}). Split the change and review each part.`);
    parts.push(`${head}\`\`\`diff\n${diff}\n\`\`\``);
    left -= diff.length;
  }
  return parts.join("\n\n");
}

async function taskFor(state: ReconcileState): Promise<string> {
  const s = REPORT_SECTIONS;
  return [
    `Spec reconciliation of the branch ${state.branch}. Its specs are meant to be the truth of what it does: find where they are not.`,
    "",
    "Compare the branch's changes below with (a) the specs the branch changed and (b) the specs that own the code it changed —",
    "a spec's `**Owns**:` line names what it owns; where none does, search the stores. Read specs with file_read on /Specs/… and",
    "app_spec_read on item-<id>/…: this conversation is on the branch, so you read the branch's specs.",
    "",
    "This run's output is your reply — write no file. Reply with the report itself, in exactly this shape:",
    "",
    `## ${s.specUpdates}`,
    `One \`### \` heading per finding: behaviour no spec describes, or a spec the branch contradicts. Begin the heading with ${AGREED} when it traces to a decision recorded on the branch (its spec, plan or conversation), else ${NEEDS_YOU}; name the spec, say what is wrong, and give the edit that would make the spec true.`,
    `## ${s.questions}`,
    "One `### ` heading per place you cannot tell intent from defect.",
    `## ${s.codeFindings}`,
    "One `### ` heading per place the code does not do what its spec says, naming both.",
    "",
    "Keep all three sections; write `None.` under one with nothing in it.",
    "",
    "## The branch's changes",
    "",
    await changes(state.repos),
  ].join("\n");
}
