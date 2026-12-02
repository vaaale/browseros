import "server-only";
import type { ToolContext } from "../../tools";
import type { Agent, AgentRunResult } from "@/lib/agent/subagents/types";
import { getAgent, refuseItemAgent } from "@/lib/agent/subagents/store";
import { getConversationActiveFeatureBranch } from "@/lib/agent/conversations-server";
import { runSubAgent } from "@/lib/agent/subagents/runner";
import { resolveStoreRoot, resolveAbsolutePath } from "@/lib/dev/spec-fs";
import { encodeNested } from "@/lib/agent/nested-events";
import { gateFor } from "../../gate";
import { runManager, type SurfaceAgentEntry } from "../../run-manager";
import { getMaxAgentSteps } from "@/lib/config/registry";
import { listMcpServers } from "@/lib/mcp/store";
import {
  namedDelegationGate,
  ephemeralDelegationGate,
  surfaceDelegationGate,
  namedComposeSystem,
  ephemeralComposeSystem,
  surfaceComposeSystem,
} from "../../delegation-gate";
import { runLocalDelegation } from "./delegate-local";
import type { StoredDelegation } from "../../delegations";

// Shared delegation branching (025-agent-delegation-v2), used by both
// agent_delegate and dev_delegate so the fixed-target Developer tool doesn't
// duplicate the claude/local split. `type: "claude"` (e.g. the seeded
// "developer" agent — development is ALWAYS done by Claude) is unaffected by
// this spec's registry unification (FR-024(a)) and continues exactly as
// today via runSubAgent/runClaudeAgent. `type: "local"` (named or ephemeral)
// runs through the new inner-loop path.

/**
 * Render a finished sub-agent run as the delegating agent's tool result.
 *
 * The rule that matters: **a run that ended in error reads as an error, no
 * matter what text it also produced.** This used to be
 *
 *     if (result.error && !result.output) return `Error: …`;
 *     const output = result.output || result.error || "";
 *
 * — the error surfaced only when the output happened to be empty. Since
 * `candidateNote` is appended to every delegation with a candidate branch, the
 * output was never empty, so `result.error` was unreachable. An OpenCode
 * startup failure (invalid config, zero steps, nothing written) reached the
 * Build Studio agent as a promotable preview; it correctly disbelieved the
 * banner, then guessed a wrong cause and re-ran the same failing delegation.
 *
 * Partial output is still reported after the error — a run that wrote three
 * files before dying should not lose that — but never *instead* of it.
 */
export function renderDelegationResult(toolName: string, result: AgentRunResult): string {
  const output = result.output || "";
  // `cancelled` is a user pressing Stop, not a failure: it keeps the normal
  // shape so the partial work reads as partial work.
  if (result.error && result.endedReason !== "cancelled") {
    return `Error: ${toolName}: ${result.error}${output ? `\n\n${output}` : ""}`;
  }
  const stopped = result.endedReason === "cancelled";
  const head = `[${result.agent} · ${result.type}] ${result.steps} step(s)${stopped ? " — stopped before finishing" : ""}`;
  const body = [stopped ? result.error : "", output].filter(Boolean).join("\n\n");
  return (
    `${head}\n\n${body}` +
    encodeNested({
      // 045 US2 (S1): the claude/OpenCode harness is starts-only — it never
      // emits a per-tool tool_result (the CLI reports its final text once). So
      // the child entries carry `status: "done"` and NO per-child result; the
      // card renders them as done cards with no per-child Output.
      events: (result.toolCalls ?? []).map((t) => ({ tool: t.tool, input: t.input, status: "done" as const })),
      output,
    })
  );
}

export async function delegateToAgent(
  def: Agent,
  isEphemeral: boolean,
  task: string,
  ctx: ToolContext,
  contentOnly: boolean,
  toolName: string,
  specPath?: string,
  /** A stored local delegation this call continues (080). */
  continuing?: StoredDelegation,
): Promise<string> {
  // An item's agent runs only in its item's own conversations (057 FR-016).
  const refusal = await refuseItemAgent(def, toolName);
  if (refusal) return refusal;
  if (def.type === "claude") {
    // A run under its caller's limits (`ctx.toolPolicy` — GitLab triage) may
    // delegate only where those limits still reach. A local delegation's inner
    // loop enforces them itself (inner-loop.ts); Claude Code's tools are its
    // own, and among them every MCP server marked "Include in dev harness" —
    // calls BOS's veto never sees (an approved triage run's Developer could
    // post `/approve` through a GitLab server there). So it is refused while
    // the harness carries any, naming them.
    if (ctx.toolPolicy) {
      const carried = (await listMcpServers()).filter((s) => s.includeInDevHarness === true).map((s) => s.name);
      if (carried.length > 0) {
        return `Error: ${toolName}: refused — this run is limited by the caller that started it, and ${def.name} runs as Claude Code, which would hold the MCP server(s) ${carried.join(", ")} outside those limits. Turn off "Include in dev harness" for them (Settings → MCP Servers) to delegate from here.`;
      }
    }
    // No catch: a conversation that cannot be read, or whose stored branch is
    // invalid, fails the delegation with its cause — read as "no branch" it sent
    // a Developer run off without the branch it was meant to work on.
    const featureBranch = await getConversationActiveFeatureBranch(ctx.conversationId);
    if (!contentOnly && !featureBranch) {
      return `Error: ${toolName}: the Developer harness requires an active feature branch. Call dev_branch_request to set one up (it prompts the user for a name), then retry the delegation.`;
    }

    // contentOnly runs provision no worktree at all (see runClaudeAgent), so
    // nothing under a spec store is otherwise reachable by the Developer's own
    // filesystem tools — resolve `specPath` to a real absolute path HERE and
    // point the Developer at it, instead of making the delegating agent
    // distill the spec's content into `task` by hand (lossy, and duplicates
    // work the Developer would do again anyway by reading the spec itself).
    let effectiveTask = task;
    if (contentOnly && specPath) {
      try {
        // Both halves take the branch. Item-owned stores were excluded here on
        // the since-outdated belief that they "reject an explicit branch
        // context" — they route through it like every other writable store
        // (branchItemStoreRoot), and excluding them produced a base path for an
        // item whose only copy is on the branch. The lookup itself failed first:
        // `Unknown spec store "item-<id>"`, which is what a real session hit at
        // `implement` and then spent three turns working around by hand-writing
        // a host path into the task body.
        await resolveStoreRoot(specPath, featureBranch);
        const abs = await resolveAbsolutePath(specPath, featureBranch ? { branch: featureBranch } : undefined);
        effectiveTask = `${task}\n\n---\nSPEC: Before implementing, read the spec (and any sibling plan.md/design.md/tasks.md/mockup.html in the same directory) at: ${abs}`;
      } catch (e) {
        return `Error: ${toolName}: specPath "${specPath}" could not be resolved: ${(e as Error).message}`;
      }
    }

    const result = await runSubAgent(def, effectiveTask, {
      onEvent: (ev) => ctx.onEvent(ev),
      contentOnly,
      featureBranch,
      interactive: true,
      // 031-self-healing scope-add (ADR-11): a `type: "claude"` delegation is a
      // SEPARATE top-level run with its own spawned CLI child, and the local
      // runner does not forward `tool_progress` to its caller's onEvent — so
      // the delegating run's abort cannot reach this child on its own.
      // Recording the parentage is what makes Stop on the parent (e.g. a
      // self-heal build-studio run) also kill this Developer process instead of
      // orphaning it mid-edit.
      parentRunId: ctx.runId,
    });
    return renderDelegationResult(toolName, result);
  }

  const run = runManager().get(ctx.runId);
  if (!run) return `Error: ${toolName}: the parent run is no longer active.`;

  if (isEphemeral) {
    const parentGate = await gateFor(ctx.agentId);
    const gate = ephemeralDelegationGate(parentGate, run.tools);
    const parentAgent = await getAgent(ctx.agentId);
    const composeSystem = ephemeralComposeSystem(
      def.systemPrompt,
      { skills: parentAgent?.skills, mcp: parentAgent?.mcp },
      // 041-tool-groups: its OWN gate, not the parent's — a delegated agent must
      // be told about the tools it can actually call (FR-010/SC-011).
      { gate, tools: run.tools },
      // 073: it works where its parent works — the same methods.
      { conversationId: ctx.conversationId, agentId: ctx.agentId },
    );
    const maxSteps = await getMaxAgentSteps();
    return runLocalDelegation(run, ctx, def.name, { systemPrompt: composeSystem, gate, kind: "ephemeral", hookAgentId: ctx.agentId }, maxSteps, task, {
      identity: { ephemeral: def },
      ...(continuing ? { continuing } : {}),
    });
  }

  const gate = await namedDelegationGate(def.id);
  const composeSystem = namedComposeSystem(def.id, { gate, tools: run.tools }, ctx.conversationId);
  const maxSteps = await getMaxAgentSteps();
  return runLocalDelegation(run, ctx, def.name, { systemPrompt: composeSystem, gate, model: def.model, kind: "named", hookAgentId: def.id }, maxSteps, task, {
    identity: { named: def.id },
    ...(continuing ? { continuing } : {}),
  });
}

/** Delegate to a window-scoped surface agent (025-agent-delegation-v2, US-4).
 *  Always `type: "local"` conceptually — a surface agent has no `type`/
 *  `model` field at all. Its Tier-2 tools (declared in `toolNames`) resolve
 *  and dispatch correctly because the inner loop shares this SAME run's
 *  `awaitFrontendResult` (FR-007, FR-011). */
export async function delegateToSurfaceAgent(
  surfaceAgent: SurfaceAgentEntry,
  task: string,
  ctx: ToolContext,
  toolName: string,
  /** A stored local delegation this call continues (080). */
  continuing?: StoredDelegation,
): Promise<string> {
  const run = runManager().get(ctx.runId);
  if (!run) return `Error: ${toolName}: the parent run is no longer active.`;

  const parentGate = await gateFor(ctx.agentId);
  const gate = surfaceDelegationGate(surfaceAgent.toolNames, parentGate);
  const composeSystem = surfaceComposeSystem(surfaceAgent.systemPrompt, { gate, tools: run.tools });
  const maxSteps = await getMaxAgentSteps();
  return runLocalDelegation(run, ctx, surfaceAgent.name, { systemPrompt: composeSystem, gate, kind: "surface", hookAgentId: ctx.agentId }, maxSteps, task, {
    identity: { surface: surfaceAgent.id },
    ...(continuing ? { continuing } : {}),
  });
}
