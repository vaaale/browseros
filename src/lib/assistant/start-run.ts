import "server-only";
import { runManager, ActiveRunError, type Run, type SurfaceAgentEntry } from "./run-manager";
import { runAgentLoop } from "./agent-loop";
import { streamModelTurn } from "./model-turn";
import { e2eScriptedTurn } from "./e2e-provider";
import { conversationIO, loadConversationMessages } from "./conversation-store";
import { lastUserIndex, newMessageId } from "./messages";
import { assistantTools } from "./registry";
import { gateFor } from "./gate";
import type { ToolDeclaration } from "./tools";
import type { Attachment } from "./messages";
import { composeHooks, globalRunHooks, type RunHooks } from "./hooks";
import { composePluginHooks, listPlugins } from "@/lib/plugins/registry";
import { composeInstructions } from "@/lib/agent/instructions";
import { getConversationActiveFeatureBranch } from "@/lib/agent/conversations-server";
import { getConfigValue, getMaxAgentSteps } from "@/lib/config/registry";
import { listDelegatableAgents } from "@/lib/agent/subagents/store";
import { logger } from "@/lib/logging";

// Glue between the HTTP routes and the framework-free run core: builds the
// loop's dependencies from real BOS services and owns the run lifecycle
// (create → loop → finish). The loop runs DETACHED from any request.

const CANCEL_WAIT_MS = 10_000;

export interface StartRunOptions {
  conversationId: string;
  agentId: string;
  message: string;
  editOfMessageId?: string;
  /** Multimodal attachments on the user message. */
  attachments?: Attachment[];
  /** Frontend tools contributed by the starting surface for THIS run. */
  surfaceTools?: ToolDeclaration[];
  /** Window-scoped surface agents active at run start (025-agent-delegation-v2). */
  surfaceAgents?: SurfaceAgentEntry[];
  /** Per-run interception hooks (in-process starters only; composed with the
   *  global registry). */
  hooks?: RunHooks[];
  /** 049-chat-steering FR-002 — delivery mode. `"steer"` means "fold this into
   *  the conversation's run if one is in flight" instead of the default "start
   *  a run, or 409 if one is already going". Deliberately ORTHOGONAL to
   *  `editOfMessageId` (FR-007): an edit-resubmit still auto-cancels and
   *  restarts even when mode is set, because rewinding the transcript and
   *  adding to it are different intentions. */
  mode?: "steer";
}

/** What `startAssistantRun` did. `steered` means the message was enqueued to
 *  the ALREADY-RUNNING `run` rather than starting a new one — the route turns
 *  that into a 200 instead of a 201. */
export interface StartRunResult {
  run: Run;
  steered: boolean;
}

/** Snapshot surface agents into `run.agents`, dropping (with a log — FR-023's
 *  backstop) any whose derived id collides with a PERSISTED agent created
 *  *after* the client's own registration-time check already passed (the one
 *  race that check cannot see). This is a backstop, not the primary
 *  mechanism — `client/surface-agents.ts`'s registration-time check is. */
async function addSurfaceAgentsWithBackstop(run: Run, agents: SurfaceAgentEntry[]): Promise<void> {
  if (agents.length === 0) return;
  // 048 FR-001b — DELEGATABLE, not picker-visible. This backstop stops a
  // surface agent from shadowing a persisted one; a delegate-only agent is
  // still persisted and still shadowable, so filtering it out here would let a
  // surface agent silently take over a pack persona's id.
  const persistedIds = new Set((await listDelegatableAgents().catch(() => [])).map((a) => a.id));
  const accepted: SurfaceAgentEntry[] = [];
  for (const a of agents) {
    if (persistedIds.has(a.id)) {
      logger().log({
        level: "warn",
        component: "assistant.surface-agents",
        conversation: run.conversationId,
        msg: "surface agent dropped at run start: persisted-id collision",
        data: {
          runId: run.id,
          conversationId: run.conversationId,
          windowId: a.windowId,
          id: a.id,
        },
      });
      continue;
    }
    accepted.push(a);
  }
  runManager().addSurfaceAgents(run, accepted);
}

// The conversation's active feature branch is surfaced to the model as prompt
// context — the first built-in extendSystemPrompt hook.
const featureBranchHook: RunHooks = {
  extendSystemPrompt: async (ctx) => {
    const branch = await getConversationActiveFeatureBranch(ctx.conversationId).catch(() => undefined);
    if (!branch) return undefined;
    return `## Active feature branch\nThis conversation already has an active feature branch \`${branch}\` for BrowserOS source changes. Do NOT call dev_branch_request — delegate the source change directly to the "developer" sub-agent.`;
  },
};

async function toolTimeoutMs(): Promise<number> {
  const sec = await getConfigValue("tools", "toolCallTimeoutSec").catch(() => undefined);
  return (typeof sec === "number" && sec > 0 ? sec : 600) * 1000;
}

export async function startAssistantRun(opts: StartRunOptions): Promise<StartRunResult> {
  const manager = runManager();

  // Three ways to meet a conversation that is already running, in priority
  // order (049 FR-003/FR-006/FR-007):
  //   mode:"steer"      → enqueue into the live run's inbox; the run continues.
  //   editOfMessageId   → auto-cancel + restart ("stop, fix, resend" is ONE
  //                       action) — unchanged, and it wins over mode.
  //   anything else     → 409, exactly as before.
  // An idle conversation ignores all of this and starts a run, which is what
  // makes mode:"steer" a graceful no-op fallback (FR-006).
  const active = manager.activeFor(opts.conversationId);
  if (active) {
    if (opts.mode === "steer" && !opts.editOfMessageId) {
      const injected = {
        id: newMessageId(),
        role: "user" as const,
        content: opts.message,
        ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
      };
      if (manager.enqueueInjection(active, injected)) {
        logger().log({
          level: "info",
          component: "assistant.run",
          conversation: opts.conversationId,
          msg: "message steered into active run",
          data: { runId: active.id, messageId: injected.id },
        });
        return { run: active, steered: true };
      }
      // The run closed its inbox between activeFor() and here — it is on its
      // way out and has no drain left to deliver this. Wait for it to settle,
      // then fall through and start a normal run: the spec's "steering into a
      // conversation whose run has already stopped behaves as a normal send".
      await Promise.race([active.done, new Promise((r) => setTimeout(r, CANCEL_WAIT_MS))]);
    } else if (!opts.editOfMessageId) {
      throw new ActiveRunError(active.id);
    } else {
      manager.cancel(active.id);
      await Promise.race([active.done, new Promise((r) => setTimeout(r, CANCEL_WAIT_MS))]);
    }
  }

  if (opts.editOfMessageId) {
    // Validate BEFORE creating the run so a bad edit is a clean 409, not a
    // run that instantly fails. The loop re-checks under its own load.
    const messages = await loadConversationMessages(opts.conversationId);
    const idx = lastUserIndex(messages);
    if (idx === -1 || messages[idx].id !== opts.editOfMessageId) {
      throw new Error(`Message ${opts.editOfMessageId} is not the last user message; cannot edit-resubmit.`);
    }
  }

  const run = manager.create(opts.conversationId, opts.agentId);
  manager.emit(run, {
    type: "run_started",
    conversationId: opts.conversationId,
    agentId: opts.agentId,
    ...(opts.editOfMessageId ? { truncatedFromMessageId: opts.editOfMessageId } : {}),
  });

  // Build directly into run.tools (not a separate local object) so it's the
  // SAME reference the loop reads every step below — later, addSurfaceTools
  // can extend this run's tool set mid-run (e.g. a window opened during this
  // very run) and the next step picks it up immediately.
  Object.assign(run.tools, assistantTools());
  manager.addSurfaceTools(run, opts.surfaceTools ?? []);

  const [gate, timeoutMs, maxSteps] = await Promise.all([gateFor(opts.agentId), toolTimeoutMs(), getMaxAgentSteps()]);
  run.toolTimeoutMs = timeoutMs;
  await addSurfaceAgentsWithBackstop(run, opts.surfaceAgents ?? []);

  // Compose plugin hooks with existing RunHooks. Plugin hooks run after
  // built-in hooks (featureBranch, global hooks) but before per-run hooks.
  const pluginHooksList = listPlugins();
  const pluginHooks: RunHooks = pluginHooksList.length > 0
    ? (() => {
        const composed = composePluginHooks(pluginHooksList, (msg) => logger().error("assistant.plugins", msg));
        return {
          beforeRun: composed.beforeRun,
          extendSystemPrompt: composed.extendSystemPrompt,
          beforeToolCall: composed.beforeToolCall,
          afterToolCall: composed.afterToolCall,
          afterRun: composed.afterRun,
          onRunFinished: composed.onRunFinished,
          onError: composed.onError,
        } as RunHooks;
      })()
    : {};

  const hooks = composeHooks(
    [featureBranchHook, ...globalRunHooks(), pluginHooks, ...(opts.hooks ?? [])],
    (msg) => logger().error("assistant.hooks", msg),
  );

  logger().log({
    level: "info",
    component: "assistant.run",
    conversation: opts.conversationId,
    msg: "run started",
    data: { runId: run.id, agentId: opts.agentId, edit: !!opts.editOfMessageId },
  });

  run.done = (async () => {
    try {
      const result = await runAgentLoop(
        {
          runId: run.id,
          conversationId: opts.conversationId,
          agentId: opts.agentId,
          signal: run.abort.signal,
          emit: (e) => manager.emit(run, e),
          // e2e runs (BOS_E2E_SCRIPTED=1 + an "@@e2e {…}" message) use a scripted
          // provider for determinism; everything else uses the real model.
          streamTurn: e2eScriptedTurn(opts.message) ?? streamModelTurn,
          // 041-tool-groups: the gate + tool map go in so the "## Tool groups"
          // block reflects what THIS run can actually call. `run.tools` is the
          // same reference the loop reads, so a surface tool added mid-run is
          // already accounted for when the block is composed.
          composeSystem: () => composeInstructions(opts.agentId, { gate, tools: run.tools }),
          tools: run.tools,
          gate,
          hooks,
          io: conversationIO(opts.conversationId, opts.agentId),
          awaitFrontendResult: (callId, ms) => manager.awaitFrontendResult(run, callId, ms),
          // 049: the inbox lives on the run (so a steer from ANY window reaches
          // it); the loop owns only WHEN its contents join the transcript.
          drainInjections: () => manager.drainInbox(run),
          closeInjections: () => manager.closeInbox(run),
          maxSteps,
          toolTimeoutMs: timeoutMs,
        },
        { userMessage: { content: opts.message, attachments: opts.attachments }, editOfMessageId: opts.editOfMessageId },
      );
      manager.finish(run, result.reason, result.error);
      logger().log({
        level: result.reason === "error" ? "error" : "info",
        component: "assistant.run",
        conversation: opts.conversationId,
        msg: `run finished: ${result.reason}`,
        data: { runId: run.id, error: result.error },
      });
    } catch (e) {
      // runAgentLoop settles internally; this is a genuine bug backstop.
      manager.finish(run, "error", (e as Error).message);
      logger().error("assistant.run", "run crashed", e);
    }
  })();

  return { run, steered: false };
}
