import "server-only";
import { logger } from "@/lib/logging";
import type { Agent, AgentRunResult, SubAgentEvent } from "@/lib/agent/subagents/types";
import type { EventRecord } from "@/lib/events/types";
import type { IntegrationState } from "../../../types";
import type { GitLabItemProjection, GitLabNoteProjection } from "../adapters/webhook";
import { DEFAULT_TRIAGE_AGENT_ID, GITLAB_WEBHOOKS_SERVICE_ID } from "../manifest";
import { GITLAB_TERMINAL_STATUS_LABEL } from "../labels";
import { pipelineConversationId } from "./pipeline";

// The thin dispatcher (R6, ADR-12). It resolves WHICH agent handles an issue
// event, hands it the entry context, and records whether the run could act.
// It contains no classification, no workflow, and no label logic — all of that
// lives in the `gitlab-issue-triage` skill the agent loads.
//
// ─────────────────────────────────────────────────────────────────────────
// Two task shapes, one per trigger (R7)
// ─────────────────────────────────────────────────────────────────────────
//
// The handler subscribes to the PREFIX `gitlab.issue.*`, so two event types
// arrive here and each needs a different opening sentence:
//
//   gitlab.issue.opened → the FRESH task. Start the pipeline.
//   gitlab.issue.noted  → the RESUME task. A human commented; pick the issue
//                         back up from whatever status label it carries.
//
// `TASK_BUILDERS` is the single place that knows which is which. A prefix
// subscription means future `gitlab.issue.*` types will arrive too, and the
// honest answer for one with no shape here is to do nothing: guessing the
// fresh task for, say, `gitlab.issue.closed` would restart a finished issue
// and comment on it again.
//
// What is NOT here is GitLab IDENTITY. The resume task tells the agent to work
// out who the MCP token acts as; the dispatcher never learns it. That is the
// R4 boundary — the handler holds no GitLab knowledge — and it is also the
// only place the knowledge is available, since the token belongs to the user's
// MCP server, not to BOS.
//
// ─────────────────────────────────────────────────────────────────────────
// Why failure is detected AFTER the run, from its outcomes
// ─────────────────────────────────────────────────────────────────────────
//
// The obvious shape for "the agent couldn't reach GitLab" is a try/catch
// around `runSubAgent`. It does not work, and the reason is worth stating
// because it is invisible from this file:
//
//   * The MCP gateway is IN-BAND. `callServerTool` (src/lib/mcp/gateway.ts)
//     returns `{ error }` for a missing or unreachable server, and the agent
//     tool (tools/server/mcp.ts) hands that to the model as an `Error: …`
//     STRING. Nothing throws.
//   * The agent loop's contract is that runs never die of tools
//     (src/lib/assistant/agent-loop.ts) — a failing tool is one more message.
//   * `runSubAgent` itself catches (runner.ts) and converts a genuine crash
//     into a returned result.
//
// So a run by an agent with NO GitLab MCP server available returns a perfectly
// clean `{ endedReason: "completed", error: undefined }`. A try/catch never
// fires, `run.error` is never set, and FR-016/SC-007's promised
// `com.bos.gitlab.triage.failed` would never be emitted: the user would see
// the issue silently untouched with nothing to explain it.
//
// The only reliable signal is therefore the run's OUTCOMES: collect the
// `tool_result` events and ask how far the run actually got.
// This is post-hoc, not a pre-flight probe — R6 removed the "is a
// GitLab-named MCP server configured" pre-check deliberately, because that
// encoded the AGENT's capability inside the HANDLER and duplicated the
// gateway's own per-call enforcement.
//
// ─────────────────────────────────────────────────────────────────────────
// Why there are THREE no-GitLab reasons and not one
// ─────────────────────────────────────────────────────────────────────────
//
// Every non-reaching run used to report `no_gitlab_mcp`. Issue #31 was the
// case that proved that wrong: the agent's `mcp` allowlist was still `[]`
// from the seed, so it had NO tools at all and produced an empty turn — yet
// the event blamed a GitLab MCP server the run had never so much as tried to
// call, and the operator went looking for a broken server that was fine.
//
// The three are distinguished by how far the run got, because each has a
// different fix, and each is a partition of the SAME collected `tool_result`
// events — total, how many were `mcp_tool_call`, and how many of those were
// `ok`:
//
//   no_output          no tool results at all → the agent never acted; the run
//                      ended with no recorded activity.
//   mcp_not_attempted  it acted, but never through `mcp_tool_call` → it never
//                      tried GitLab, so the GitLab server is not implicated;
//                      the `cause` says how many calls it DID make.
//   mcp_rejected       it DID call GitLab MCP and every call failed → a real
//                      MCP failure, and the first one's own error text rides
//                      along in `cause` ("401 Unauthorized …") so the operator
//                      reads what happened instead of a guess.
//
// None of the three claims anything the run did not demonstrate. That is the
// rule the old single `no_gitlab_mcp` broke: it asserted "the agent has no
// usable GitLab MCP server" for runs that had never called one.
//
// ─────────────────────────────────────────────────────────────────────────
// A no-op resume is a SUCCESS, and why that falls out for free
// ─────────────────────────────────────────────────────────────────────────
//
// R7's self-terminating branch means the commonest resume run does nothing:
// the agent sees that the newest note is its own, posts no comment and changes
// no label. Reporting that as a failure would raise a spurious
// `com.bos.gitlab.triage.failed` for every comment the agent has ever posted.
//
// Nothing special is needed to get this right, because the analysis above asks
// "how far did the run get", never "did it write anything". A real no-op
// resume still READS GitLab — the issue, its notes, the token's own identity —
// so it produces successful `mcp_tool_call`s and lands on the success branch.
// Zero successful MCP calls still means exactly what it meant before: the
// agent could not reach GitLab at all, and did not even manage the reads.
//
// The corollary is worth stating: this dispatcher cannot distinguish a
// deliberate no-op from a run that read the issue and then gave up, and it
// should not try. Once a run has touched GitLab, what it did there is the
// skill's story to tell — in a comment, or a `Failed` label.

const LOG_COMPONENT = "integrations.gitlab.triage";

// Re-exported so a reader of the dispatcher sees the default it resolves to;
// it is DECLARED in the manifest because the settings panel needs it and this
// module is server-only.
export { DEFAULT_TRIAGE_AGENT_ID };

/** Emitted whenever the issue could not be worked. FR-016 / SC-007's surface. */
export const GITLAB_TRIAGE_FAILED_EVENT = "com.bos.gitlab.triage.failed";

/** The two kernel event types this dispatcher has a task shape for. Declared
 *  here, beside the shapes themselves, and imported by the handler for its
 *  registration — one source of truth for "what re-enters triage". */
export const GITLAB_ISSUE_OPENED_EVENT = "gitlab.issue.opened";
export const GITLAB_ISSUE_NOTED_EVENT = "gitlab.issue.noted";

/** The agent tool every GitLab read/write goes through. */
const MCP_CALL_TOOL = "mcp_tool_call";

export type TriageFailureReason =
  | "agent_not_found"
  | "run_error"
  | "no_output"
  | "mcp_not_attempted"
  | "mcp_rejected";

export interface TriageDispatchOutcome {
  /** True once `runSubAgent` was actually entered. */
  dispatched: boolean;
  agentId: string;
  runId?: string;
  failure?: { reason: TriageFailureReason; cause?: string };
}

/**
 * The three seams this module reaches through. Isolated so the dispatcher's
 * deterministic behaviour — agent resolution, task shape, and the outcome
 * analysis above — is testable without a model, a data dir, or the kernel.
 * Same `_…ForTests` convention as `_setAgentLayerForTests` in self-heal.
 */
export interface TriageLayer {
  getAgent: (idOrName: string) => Promise<Agent | undefined>;
  runSubAgent: (
    agent: Agent,
    task: string,
    opts: { contentOnly?: boolean; conversationId?: string; onEvent?: (e: SubAgentEvent) => void },
  ) => Promise<AgentRunResult>;
  /** R8 — create the per-issue ghost conversation before a conversation-bound
   *  run. Seamed alongside the run because the two are one step: a run bound
   *  to a conversation that does not exist yet would have nowhere for
   *  `gitlab_start_feature` to bind a branch. */
  seedConversation: (conversationId: string, agentId: string, task: string) => Promise<void>;
  readState: (integrationId: string) => Promise<IntegrationState>;
  emit: (req: { type: string; payload: Record<string, unknown>; source: { appId: string; name: string } }) => Promise<unknown>;
}

async function realTriageLayer(): Promise<TriageLayer> {
  const [{ getAgent }, { runSubAgent }, { readState }, api] = await Promise.all([
    import("@/lib/agent/subagents/store"),
    import("@/lib/agent/subagents/runner"),
    import("../../../state/store"),
    import("@/lib/events/api"),
  ]);
  const { seedPipelineConversation } = await import("./pipeline");
  return { getAgent, runSubAgent, seedConversation: seedPipelineConversation, readState, emit: (req) => api.emit(req) };
}

let layerImpl: () => Promise<TriageLayer> = realTriageLayer;

/** Tests only. `null` restores the real layer. */
export function _setTriageLayerForTests(override: TriageLayer | null): void {
  layerImpl = override ? async () => override : realTriageLayer;
}

function text(payload: Record<string, unknown>, key: string): string {
  const v = payload[key];
  return typeof v === "string" ? v : "";
}

function count(payload: Record<string, unknown>, key: string): number | undefined {
  const v = payload[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function issueContext(payload: Record<string, unknown>): Partial<GitLabItemProjection> {
  const author = payload.author && typeof payload.author === "object" ? (payload.author as Record<string, unknown>) : {};
  return {
    projectId: count(payload, "projectId"),
    projectPath: text(payload, "projectPath"),
    iid: count(payload, "iid"),
    title: text(payload, "title"),
    labels: Array.isArray(payload.labels) ? payload.labels.filter((l): l is string => typeof l === "string") : [],
    author: { name: text(author, "name"), username: text(author, "username") },
    url: text(payload, "url"),
    description: text(payload, "description"),
  } as Partial<GitLabItemProjection>;
}

/**
 * The entry context, and only the entry context. The pipeline itself — classify,
 * run the matching workflow, swap status labels, end at `Needs Review` — lives
 * in the skill named below, so that editing the skill changes the behaviour
 * without touching this integration.
 *
 * The closing sentence restates the Q2 autonomy boundary even though the skill
 * also carries it: it is the one rule whose violation is irreversible from
 * BOS's side (a closed issue, an opened MR), so it is worth saying twice.
 */
export function buildTriageTask(payload: Record<string, unknown>): string {
  const ctx = issueContext(payload);
  const project = ctx.projectPath ? `#${ctx.projectId} (${ctx.projectPath})` : `#${ctx.projectId}`;
  const labels = ctx.labels && ctx.labels.length ? ctx.labels.join(", ") : "(none)";
  const author = ctx.author?.username ? `${ctx.author.name} (@${ctx.author.username})` : ctx.author?.name || "(unknown)";
  return [
    "A new GitLab issue was opened. Use the `gitlab-issue-triage` skill to work it",
    "through the pipeline.",
    "",
    "Context:",
    `- project: ${project}`,
    `- issue:   #${ctx.iid} "${ctx.title}"`,
    `- url:     ${ctx.url}`,
    `- labels:  ${labels}`,
    `- author:  ${author}`,
    "- description:",
    ctx.description || "(empty)",
    "",
    "Read the current issue via the GitLab MCP server, classify it, run the matching",
    "workflow, and update it with comments and status labels as you go.",
    `Never close the issue or open a merge request — end at the \`${GITLAB_TERMINAL_STATUS_LABEL}\` status label.`,
  ].join("\n");
}

function noteContext(payload: Record<string, unknown>): Partial<GitLabNoteProjection> {
  const author = payload.author && typeof payload.author === "object" ? (payload.author as Record<string, unknown>) : {};
  return {
    projectId: count(payload, "projectId"),
    iid: count(payload, "iid"),
    note: text(payload, "note"),
    author: { name: text(author, "name"), username: text(author, "username") },
    issueLabels: Array.isArray(payload.issueLabels)
      ? payload.issueLabels.filter((l): l is string => typeof l === "string")
      : [],
    url: text(payload, "url"),
  };
}

/**
 * The re-entry task (R7). A human commented on an issue the agent has already
 * touched, and the pipeline picks up from the issue's own status label.
 *
 * Three things in this text are load-bearing and none of them can move into
 * this file's code:
 *
 *  1. **Identity is the agent's to establish.** Every comment the agent posts
 *     comes back as another `gitlab.issue.noted`, and the receiver cannot tell
 *     the agent's note from a human's — they are the same webhook shape. The
 *     only party that can tell is the one holding the MCP token, so the
 *     instruction is to ask the server who it acts as. BOS has no GitLab
 *     credential and cannot answer this (R1/R4).
 *  2. **The self-terminating branch.** "Newest note is mine ⇒ post nothing,
 *     change nothing, stop" is what turns a potential comment loop into one
 *     cheap no-op run per agent comment. Without it this feature oscillates.
 *  3. **One reply per dispatch.** A run that posts two comments generates two
 *     no-op dispatches, and an agent that "acknowledges" its own note never
 *     stops at all.
 *  4. **R8 — the branch instruction names the TOOL, never a branch.** The
 *     dispatcher can see from `issueLabels` that the issue is at a gate; it
 *     cannot see whether the comment APPROVES or gives FEEDBACK, because that
 *     is a semantic read (FR-027) only the model can make. Pre-computing a
 *     branch here would burn a feature number for every piece of feedback and
 *     collide with itself on the eventual approval. So the task hands over
 *     `gitlab_start_feature` and the two approval references, and the agent —
 *     which owns the labels, and therefore the state — decides.
 *
 * The note text rides along verbatim (already truncated by the receiver) so the
 * agent knows what it is answering before its first MCP call. So do the issue's
 * labels, which are the gate signal the agent resumes from.
 */
export function buildResumeTask(payload: Record<string, unknown>): string {
  const ctx = noteContext(payload);
  const author = ctx.author?.username ? `@${ctx.author.username}` : "a human";
  const labels = ctx.issueLabels && ctx.issueLabels.length ? ctx.issueLabels.join(", ") : "(none)";
  return [
    `A human commented on GitLab issue #${ctx.iid} in project #${ctx.projectId} (${ctx.url}).`,
    `The note (by ${author}): ${ctx.note || "(empty)"}`,
    `The issue's labels when the comment arrived: ${labels}`,
    "",
    "Resume the `gitlab-issue-triage` pipeline for this issue. Read the issue and its",
    "notes via the GitLab MCP server. Determine your OWN GitLab identity from the MCP",
    "server (the token's user). Then:",
    "- If the newest note is from a HUMAN (not you): resume from the issue's CURRENT",
    "  status label and address their comment — if you were at `Needs Input`, they",
    `  answered your question, so continue from where you stopped; if at \`${GITLAB_TERMINAL_STATUS_LABEL}\`,`,
    `  revise your deliverable per their feedback and re-post it (keep \`${GITLAB_TERMINAL_STATUS_LABEL}\`).`,
    "  Update the status label as you go. Post exactly one reply.",
    "- If the newest note is YOUR OWN, or there is no new human input: do NOTHING —",
    "  post no comment, change no label, and stop. (This is how the loop self-terminates.)",
    "",
    "If the issue is at a human-waiting status (`Spec Drafted` / `Fix Proposed` /",
    "`Design Complete`), the comment is either an APPROVAL or FEEDBACK — decide which,",
    "and say which you decided in your reply.",
    "- APPROVAL at `Spec Drafted` / `Fix Proposed`: read `references/approve-spec.md`.",
    "- APPROVAL at `Design Complete`: read `references/approve-design.md`.",
    "  On approval you may advance the spec pipeline on this issue's feature branch:",
    "  create it (ordinary naming) with the `gitlab_start_feature` tool, write the real",
    "  spec-kit artifacts to the spec store (spec.md; mockup.html + design.md where the",
    "  feature has a UI surface; plan.md + tasks.md after design approval), and after",
    "  design approval delegate the implementation to the Developer via `dev_delegate`",
    "  (TDD, same branch). Post the produced artifacts back to the issue — attach them",
    "  where the MCP server supports it, else a comment — naming the branch and the",
    "  spec path.",
    "- FEEDBACK: revise the deliverable, re-post it, and stay in the same status.",
    "  On feedback, do NOT create a branch — a revision must not burn a feature number.",
    "",
    "Never close the issue or open a merge request, and never promote or merge —",
    "the boundary still applies. Promotion is the user's action, always.",
  ].join("\n");
}

/**
 * Which task shape a record gets, or `undefined` for a `gitlab.issue.*` type
 * this dispatcher does not handle. See the header: the prefix subscription
 * makes "no shape ⇒ do nothing" a real branch, not a defensive nicety.
 */
const TASK_BUILDERS: Record<string, (payload: Record<string, unknown>) => string> = {
  [GITLAB_ISSUE_OPENED_EVENT]: buildTriageTask,
  [GITLAB_ISSUE_NOTED_EVENT]: buildResumeTask,
};

export function taskForRecord(record: Pick<EventRecord, "type" | "payload">): string | undefined {
  return TASK_BUILDERS[record.type]?.(record.payload ?? {});
}

/** True when this dispatcher knows what to do with the type — the handler's
 *  guard, so its ack reports honestly without a second copy of the list. */
export function isTriageEventType(type: string): boolean {
  return type in TASK_BUILDERS;
}

/** Which agent the panel's Workflow card currently points at. */
async function resolveTriageAgentId(layer: TriageLayer): Promise<string> {
  const state = await layer.readState("gitlab");
  const configured = state.services[GITLAB_WEBHOOKS_SERVICE_ID]?.config?.triageAgentId;
  const trimmed = typeof configured === "string" ? configured.trim() : "";
  return trimmed || DEFAULT_TRIAGE_AGENT_ID;
}

/** A `cause` is read by a human in the event viewer, not parsed — cap it.
 *  Wide enough for a whole MCP error line plus the JSON body GitLab returns
 *  with it, which is the part that names the actual problem. */
const MAX_CAUSE_CHARS = 300;

interface ToolResult {
  name: string;
  result: string;
  ok: boolean;
}

/**
 * Did this one MCP call reach GitLab? `ok` comes straight from the runner,
 * which derives it from the loop's own `Error: …` convention; the extra string
 * check covers a caller (or a future runner) that reports `ok` optimistically
 * while the payload is an in-band error.
 */
function mcpCallSucceeded(r: ToolResult): boolean {
  return r.ok && !r.result.startsWith("Error: ");
}

/**
 * What the MCP server itself said, verbatim — this is the whole value of the
 * `mcp_rejected` reason over a generic sentence, so it is passed through
 * rather than interpreted, and only bounded in length.
 */
function mcpRejectedCause(failed: ToolResult): string {
  const text = failed.result.trim();
  if (!text) return "the GitLab MCP call failed without an error message";
  return text.length > MAX_CAUSE_CHARS ? `${text.slice(0, MAX_CAUSE_CHARS)}…` : text;
}

/**
 * The run acted, but not through GitLab. The call COUNT is the evidence that
 * separates this from `no_output` at a glance, and the agent is named because
 * the panel's picker means it is not necessarily the default one.
 */
function notAttemptedCause(toolCalls: number, agentId: string): string {
  return (
    `The agent made ${toolCalls} tool call(s) but never attempted a GitLab MCP call — check that a ` +
    `GitLab MCP server is in the agent's mcp allowlist (Settings → Agents → ${agentId})`
  );
}

/**
 * Hand one `gitlab.issue.*` record to the configured agent — a fresh pipeline
 * for `opened`, a resume for `noted`. Launched fire-and-forget by the handler,
 * so it NEVER throws: every failure path ends in a
 * `com.bos.gitlab.triage.failed` event and a returned outcome.
 *
 * The original event is already durably recorded before this runs, so nothing
 * here can lose the fact that the issue arrived.
 */
export async function dispatchToAgent(record: EventRecord): Promise<TriageDispatchOutcome> {
  const layer = await layerImpl();
  const payload = record.payload ?? {};
  const ctx = issueContext(payload);

  const task = taskForRecord(record);
  if (!task) {
    // Not a failure — there is simply nothing this dispatcher does with the
    // type. Emitting `triage.failed` here would report a defect every time the
    // prefix picked up a new `gitlab.issue.*` event nobody asked it to handle.
    logger().debug(LOG_COMPONENT, "no task shape for this event type — not dispatching", {
      type: record.type,
      eventId: record.id,
    });
    return { dispatched: false, agentId: DEFAULT_TRIAGE_AGENT_ID };
  }

  const fail = async (
    agentId: string,
    reason: TriageFailureReason,
    cause: string | undefined,
    dispatched: boolean,
    runId?: string,
  ): Promise<TriageDispatchOutcome> => {
    logger().warn(LOG_COMPONENT, `triage did not complete: ${reason}`, {
      agentId,
      reason,
      cause,
      eventId: record.id,
      iid: ctx.iid,
    });
    await layer.emit({
      type: GITLAB_TRIAGE_FAILED_EVENT,
      source: { appId: "gitlab", name: "GitLab" },
      payload: {
        reason,
        agentId,
        eventId: record.id,
        projectId: ctx.projectId,
        iid: ctx.iid,
        url: ctx.url,
        ...(runId ? { runId } : {}),
        ...(cause ? { cause } : {}),
        summary: `GitLab triage failed (${reason}) for issue #${ctx.iid}`,
      },
    });
    return { dispatched, agentId, ...(runId ? { runId } : {}), failure: { reason, ...(cause ? { cause } : {}) } };
  };

  let agentId = DEFAULT_TRIAGE_AGENT_ID;
  try {
    agentId = await resolveTriageAgentId(layer);
    const agent = await layer.getAgent(agentId);
    if (!agent) {
      return await fail(agentId, "agent_not_found", `no agent "${agentId}" is installed`, false);
    }

    // ── R8: which conversation the run is bound to, and why it differs ─────
    //
    // `opened` → a FRESH classify. Its deliverable is a GitLab comment, there
    // is no branch-gated write anywhere in it, and it must not leave a
    // conversation behind for an issue nobody has approved. Genuinely
    // headless, exactly as before.
    //
    // `noted`  → a RESUME, which MAY turn out to be an approval. An approval
    // calls `gitlab_start_feature`, which binds a branch to `ctx.conversationId`
    // — so the run has to be ON a conversation before its first token, or
    // there is nothing to bind to. The id is derived from the ISSUE, so the
    // branch an approval binds is still there when the next approval arrives.
    //
    // The conversation is seeded for EVERY note, including the ones that turn
    // out to be the agent's own no-op. That is the cheap half of the trade: a
    // ghost conversation costs one small file, whereas deciding up front which
    // notes deserve one would mean reading the comment's intent in the
    // dispatcher — the exact judgement (FR-027) that belongs to the model.
    const conversationId =
      record.type === GITLAB_ISSUE_NOTED_EVENT
        ? pipelineConversationId(ctx.projectId ?? 0, ctx.iid ?? 0)
        : undefined;
    if (conversationId) await layer.seedConversation(conversationId, agentId, task);

    const toolResults: ToolResult[] = [];
    const run = await layer.runSubAgent(agent, task, {
      // `contentOnly` is passed on the FRESH path only, and its absence on the
      // resume path is load-bearing rather than an omission. It is inert for
      // the agent's own `local` run (only the Claude harness reads it), but it
      // PROPAGATES to a nested `dev_delegate` → `runClaudeAgent`, where
      // `contentOnly: true` takes the standalone-content path and REFUSES a
      // bos-core source edit. Approval-2 delegates real dev work on the
      // branch, so this path must not express an opinion at all.
      ...(conversationId ? { conversationId } : { contentOnly: true }),
      onEvent: (e) => {
        if ("type" in e && e.type === "tool_result") {
          toolResults.push({ name: e.name, result: e.result, ok: e.ok });
        }
      },
    });

    if (run.error || run.endedReason === "error") {
      return await fail(agentId, "run_error", run.error ?? "the agent run ended in an error", true, run.runId);
    }
    // Shortest-run-first: each check assumes the previous one did not match, so
    // the reason names how far the run actually got (see the header comment).
    const mcpCallResults = toolResults.filter((r) => r.name === MCP_CALL_TOOL);
    if (toolResults.length === 0) {
      return await fail(
        agentId,
        "no_output",
        "The agent run produced no tool calls — the run ended with no recorded activity",
        true,
        run.runId,
      );
    }
    if (mcpCallResults.length === 0) {
      return await fail(agentId, "mcp_not_attempted", notAttemptedCause(toolResults.length, agentId), true, run.runId);
    }
    if (!mcpCallResults.some(mcpCallSucceeded)) {
      // Every one failed, so the first of them IS the first failure — and it is
      // the one worth quoting: later calls are usually the same error repeated.
      return await fail(agentId, "mcp_rejected", mcpRejectedCause(mcpCallResults[0]), true, run.runId);
    }

    logger().info(LOG_COMPONENT, "triage run finished", {
      agentId,
      runId: run.runId,
      iid: ctx.iid,
      endedReason: run.endedReason,
      mcpCalls: mcpCallResults.length,
    });
    return { dispatched: true, agentId, runId: run.runId };
  } catch (err) {
    // Anything the seams themselves threw (a corrupt state.json, the agent
    // store unavailable). Not the no-MCP case — that one never throws, which
    // is the whole point of the outcome analysis above.
    return await fail(agentId, "run_error", (err as Error).message, false);
  }
}
