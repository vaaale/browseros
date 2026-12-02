import "server-only";
import type { ToolContext } from "../../tools";
import type { Run } from "../../run-manager";
import { runInnerLoop, checkDelegationDepth, type InnerLoopSpec } from "../../inner-loop";
import { encodeNested } from "@/lib/agent/nested-events";
import { logger } from "@/lib/logging";
import { ConversationNotFoundError } from "../../conversation-store";
import {
  claimDelegation,
  DelegationContinueError,
  newDelegationId,
  saveDelegation,
  type DelegationIdentity,
  type StoredDelegation,
} from "../../delegations";

// Shared `type: "local"` delegation path (025-agent-delegation-v2), used by
// both agent_delegate and dev_delegate: depth guard → runInnerLoop →
// lifecycle logging (FR-027) → the same
// "[agent · type] N step(s)\n\n<output>" + encodeNested() envelope the tool
// has always produced, so the nested-card renderer needs no changes. 080: the
// header also names the delegation's `continue` id, and its transcript is kept
// in the conversation so the parent can re-engage the same sub-agent.

export async function runLocalDelegation(
  run: Run,
  ctx: ToolContext,
  agentLabel: string,
  spec: InnerLoopSpec,
  maxSteps: number,
  task: string,
  /** What it runs as, and — when continuing — the stored delegation (080). */
  keep: { identity: DelegationIdentity; continuing?: StoredDelegation },
): Promise<string> {
  const depthCheck = checkDelegationDepth({
    conversationId: ctx.conversationId,
    agentId: ctx.agentId,
    delegationDepth: ctx.delegationDepth,
  });
  if (!depthCheck.ok) return `Error: agent_delegate: ${depthCheck.error}`;

  logger().log({
    level: "info",
    component: "assistant.delegate",
    conversation: ctx.conversationId,
    msg: "delegation started",
    data: { kind: spec.kind, agentId: agentLabel, depth: ctx.delegationDepth ?? 0, maxSteps },
  });

  const id = keep.continuing?.id ?? newDelegationId();
  let release: () => void;
  try {
    release = claimDelegation(ctx.conversationId, id);
  } catch (err) {
    if (err instanceof DelegationContinueError) return `Error: agent_delegate: ${err.message}`;
    throw err;
  }
  let result: Awaited<ReturnType<typeof runInnerLoop>>;
  try {
    result = await runInnerLoop(run, ctx, spec, task, maxSteps, keep.continuing?.messages);
  } finally {
    release();
  }

  logger().log({
    level: result.reason === "error" ? "error" : "info",
    component: "assistant.delegate",
    conversation: ctx.conversationId,
    msg: `delegation finished: ${result.reason}`,
    data: { agentId: agentLabel, kind: spec.kind, steps: result.steps, reason: result.reason },
    ...(result.error ? { err: { message: result.error } } : {}),
  });

  if (result.error) return `Error: agent_delegate: ${result.error}`;
  const output = result.output;
  const kept = await keepDelegation(ctx.conversationId, { id, label: agentLabel, identity: keep.identity, messages: result.messages, updatedAt: Date.now() });
  const summary = `[${agentLabel} · local] ${result.steps} step(s)${kept ? ` · continue: "${id}"` : ""}\n\n${output}`;
  // 045 US2 (B1): encode the FULL per-child terminal list (result?/status?/
  // nested?) — not just the starts — so a done delegation's child-card tree
  // rebuilds from the persisted string after a reload (when progress[] is empty).
  return summary + encodeNested({ events: result.results, output });
}

/** Keep the transcript for a continuation. A run with no conversation file
 *  (a headless run's ephemeral id) has nowhere to keep it: it is then not
 *  continuable, and its result offers no id. */
async function keepDelegation(conversationId: string, d: StoredDelegation): Promise<boolean> {
  try {
    await saveDelegation(conversationId, d);
    return true;
  } catch (err) {
    if (err instanceof ConversationNotFoundError) return false;
    throw err;
  }
}
