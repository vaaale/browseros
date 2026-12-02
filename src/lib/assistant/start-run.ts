import "server-only";
import { runManager, ActiveRunError, type Run, type SurfaceAgentEntry } from "./run-manager";
import { loadVoiceConfig } from "@/lib/voice/config";
import { trackRunSpeech } from "@/lib/voice/speech-claims";
import { getConversationVoice } from "@/lib/voice/conversation-voice";
import { getConversationReasoningEffort } from "@/lib/assistant/conversation-reasoning";
import type { ConversationVoice } from "@/lib/voice/types";
import { runAgentLoop } from "./agent-loop";
import { streamModelTurn } from "./model-turn";
import { e2eScriptedTurn } from "./e2e-provider";
import { conversationIO, loadConversationAlternatives, loadConversationMessages, settleRunFor, truncateAt } from "./conversation-store";
import type { AlternativesIndex } from "./alternatives";
import { lastUserIndex, newMessageId, stamped } from "./messages";
import { assistantTools } from "./registry";
import { gateFor } from "./gate";
import type { ToolDeclaration } from "./tools";
import type { Attachment } from "./messages";
import type { HookSet } from "./hooks";
import { selectRunHooks } from "./run-hooks";
import { composeInstructionBlocks } from "@/lib/agent/instructions";
import { acquireRunLease, releaseRunLease, runLeaseHolder, type RunLease } from "@/lib/locks/conversation-lock";
import { getConfigValue, getMaxAgentSteps } from "@/lib/config/registry";
import { listResolvableAgents, refuseItemAgentOutside } from "@/lib/agent/subagents/store";
import { logger } from "@/lib/logging";
import type { Sampling } from "@/lib/agent/sampling";

// Glue between the HTTP routes and the framework-free run core: builds the
// loop's dependencies from real BOS services and owns the run lifecycle
// (create → loop → finish). The loop runs DETACHED from any request.

const CANCEL_WAIT_MS = 10_000;

/** A run that cannot be started because the REQUEST is wrong — not a fault in
 *  BOS. Carries the status the route answers with, so the route maps errors by
 *  CLASS rather than by matching their text (it used to regex the message, and
 *  sent every other validation failure to 500).
 *
 *  THE policy for what a run request may ask lives here, beside the code that
 *  acts on it. The route checks input SHAPE only. It used to keep its own,
 *  stricter "a message is required" rule and check it first — which is why
 *  059's content-less Regenerate, Continue and draft were unreachable over
 *  HTTP while working perfectly when called in-process. */
export class RunRequestError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 409 = 400,
  ) {
    super(message);
    this.name = "RunRequestError";
  }
}

export interface StartRunOptions {
  conversationId: string;
  agentId: string;
  /** Required for a normal reply. Omitted ONLY with `editOfMessageId`, which
   *  then means "answer that same message again" (059 FR-023). */
  message?: string;
  editOfMessageId?: string;
  /** Multimodal attachments on the user message. */
  attachments?: Attachment[];
  /** Frontend tools contributed by the starting surface for THIS run. */
  surfaceTools?: ToolDeclaration[];
  /** Window-scoped surface agents active at run start (025-agent-delegation-v2). */
  surfaceAgents?: SurfaceAgentEntry[];
  /** Per-run interception hooks (in-process starters only; composed with the
   *  global registry). */
  hooks?: HookSet[];
  /** 049-chat-steering FR-002 — delivery mode. `"steer"` means "fold this into
   *  the conversation's run if one is in flight" instead of the default "start
   *  a run, or 409 if one is already going". Deliberately ORTHOGONAL to
   *  `editOfMessageId` (FR-007): an edit-resubmit still auto-cancels and
   *  restarts even when mode is set, because rewinding the transcript and
   *  adding to it are different intentions. */
  mode?: "steer";
  /** What this run PRODUCES — distinct from `mode`, which is delivery
   *  (059 FR-022). Absent is an ordinary reply. */
  generation?: "continue" | "draft";
  /** Sampling this run asks for (060 FR-016). Wins per parameter over a
   *  `runOptions` provider's defaults. */
  sampling?: Sampling;
  /** The one-off question a `draft` answers; never persisted. */
  instruction?: string;
  /** Persist a partial reply if this run is stopped mid-turn (059 FR-024).
   *  Off by default: discarding it is a recorded 2026-07-11 decision. */
  keepPartialOnStop?: boolean;
  /** The caller will speak this run's replies (061 FR-004, C-1): with voice
   *  output on, a speech CLAIM is registered with the run itself, so a run
   *  cannot finish before the request to speak it arrives. */
  speak?: boolean;
  /** Where this conversation's work happens (073 FR-004): Build Studio sends
   *  its selection. Validated here, once, for every starter, and persisted on
   *  the conversation before the run composes its prompt — so the run, its
   *  tools and its delegations get the method that governs it. */
  workContext?: unknown;
}

/** What `startAssistantRun` did. `steered` means the message was enqueued to
 *  the ALREADY-RUNNING `run` rather than starting a new one — the route turns
 *  that into a 200 instead of a 201. */
export interface StartRunResult {
  run: Run;
  steered: boolean;
  /** The speech claim, when `speak` was asked and voice output is on (061).
   *  Null otherwise — including a message steered into a run already going,
   *  which is spoken (or not) as that run already was. */
  claimId: string | null;
  /** The conversation's voice this run is spoken in (066 ADR-4) — read once,
   *  before the run. Non-null only with a `claimId`. */
  voice: ConversationVoice | null;
}

/** Snapshot surface agents into `run.agents`, dropping (with a log — FR-023's
 *  backstop) any whose derived id collides with a PERSISTED agent created
 *  *after* the client's own registration-time check already passed (the one
 *  race that check cannot see). This is a backstop, not the primary
 *  mechanism — `client/surface-agents.ts`'s registration-time check is. */
async function addSurfaceAgentsWithBackstop(run: Run, agents: SurfaceAgentEntry[]): Promise<void> {
  if (agents.length === 0) return;
  // Every persisted agent, not just the picker's or the delegatable ones (048
  // FR-001b, 057 S11): this backstop stops a surface agent from shadowing a
  // persisted one, and a delegate-only agent — or an item's own — is still
  // persisted and still shadowable.
  // No catch: an empty list here would switch the backstop off exactly when it
  // could not check. A failure to list agents fails the run start instead.
  const persistedIds = new Set((await listResolvableAgents()).map((a) => a.id));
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

async function toolTimeoutMs(): Promise<number> {
  // No catch: a damaged tools.json is an error, not the default timeout.
  const sec = await getConfigValue("tools", "toolCallTimeoutSec");
  return (typeof sec === "number" && sec > 0 ? sec : 600) * 1000;
}

export async function startAssistantRun(opts: StartRunOptions): Promise<StartRunResult> {
  const manager = runManager();

  // An item's agent runs only in its item's own conversations (062 A-8) — the
  // precondition its tools' scope rests on. Refused before anything else: the
  // request is wrong, whatever the conversation is doing.
  const misplaced = await refuseItemAgentOutside(opts.agentId, opts.conversationId);
  if (misplaced) throw new RunRequestError(misplaced, 403);

  // Three ways to meet a conversation that is already running, in priority
  // order (049 FR-003/FR-006/FR-007):
  //   mode:"steer"      → enqueue into the live run's inbox; the run continues.
  //   editOfMessageId   → auto-cancel + restart ("stop, fix, resend" is ONE
  //                       action) — unchanged, and it wins over mode.
  //   anything else     → 409, exactly as before.
  // An idle conversation ignores all of this and starts a run, which is what
  // makes mode:"steer" a graceful no-op fallback (FR-006).
  // A draft neither appends nor persists, so there is no write to race: it may
  // run alongside a live reply (059 FR-022, Clarify).
  const active = opts.generation === "draft" ? undefined : manager.activeInThisProcess(opts.conversationId);
  // A run in ANOTHER process is invisible to `manager` (063 G-2): the run
  // manager is per-process, so a local "no run here" is only ever optimistic.
  // Starting a second run against a conversation someone else is already
  // writing is exactly how the 055 rating is lost, so it is refused — with the
  // holder named, because "busy" alone sends the user looking in the wrong
  // process.
  if (!active && opts.generation !== "draft") {
    const holder = await runLeaseHolder(opts.conversationId);
    if (holder) throw new ActiveRunError(`a run in pid ${holder.pid} on ${holder.host}${holder.label ? ` (${holder.label})` : ""}`);
  }
  if (active) {
    if (opts.mode === "steer" && !opts.editOfMessageId) {
      const injected = stamped({
        id: newMessageId(),
        role: "user" as const,
        content: opts.message,
        ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
      });
      if (manager.enqueueInjection(active, injected)) {
        logger().log({
          level: "info",
          component: "assistant.run",
          conversation: opts.conversationId,
          msg: "message steered into active run",
          data: { runId: active.id, messageId: injected.id },
        });
        return { run: active, steered: true, claimId: null, voice: null };
      }
      // The run closed its inbox between activeFor() and here — it is on its
      // way out and has no drain left to deliver this. Wait for it to settle,
      // then fall through and start a normal run: the spec's "steering into a
      // conversation whose run has already stopped behaves as a normal send".
      await Promise.race([active.done, new Promise((r) => setTimeout(r, CANCEL_WAIT_MS))]);
    } else if (!opts.editOfMessageId) {
      throw new ActiveRunError(active.id);
    } else {
      // An edit-resubmit replaces the run answering that message. Cancelled
      // and SETTLED — not given CANCEL_WAIT_MS and then raced: the loop saves
      // its whole array at every step, so a run still settling when the cut
      // lands puts the cut messages straight back (059 FR-020).
      await settleRunFor(opts.conversationId, "cancel");
    }
  }

  // Delivery and generation are different questions, so a request that answers
  // both is a caller bug rather than a precedence rule to resolve silently
  // (059 FR-022, ADR-5).
  if (opts.mode === "steer" && opts.generation) {
    throw new RunRequestError("mode:'steer' is delivery and `generation` is what to produce — a request cannot set both");
  }
  if (opts.generation === "draft" && opts.keepPartialOnStop) {
    throw new RunRequestError("keepPartialOnStop does not apply to a draft: nothing is persisted for it to keep");
  }

  // The text that STARTS this run. Normally `opts.message`; for a content-less
  // edit-resubmit it is the kept message's own content, which is what the
  // scripted e2e provider reads its directive from (e2e-provider.ts: "the
  // script is chosen from the message that STARTED the run").
  let startingText = opts.message;
  /** Where an edit-resubmit cuts the transcript, decided while validating and
   *  carried out last, just before the run is created. */
  let cutFrom: string | undefined;
  /** A regenerate keeps the reply it cuts (064 FR-001, C-3); an edit cuts the
   *  message itself, and its versions go with it (FR-011). */
  let regenerate = false;
  if (opts.editOfMessageId) {
    // Validate BEFORE creating the run so a bad edit is a clean 409, not a
    // run that instantly fails. Read after the old run (if any) has settled,
    // so what it wrote is in the file and inside the cut.
    const messages = await loadConversationMessages(opts.conversationId);
    const idx = lastUserIndex(messages);
    if (idx === -1 || messages[idx].id !== opts.editOfMessageId) {
      throw new RunRequestError(`Message ${opts.editOfMessageId} is not the last user message; cannot edit-resubmit.`, 409);
    }
    if (startingText === undefined) {
      // Regenerate: the message stays, and only its answer goes.
      startingText = messages[idx].content ?? "";
      cutFrom = messages[idx + 1]?.id;
      regenerate = true;
    } else if (!startingText.trim() && !opts.attachments?.length) {
      // A message that is THERE but blank is an edit to nothing — it would
      // replace what the user said with "". A regenerate omits the message.
      throw new RunRequestError("an edit cannot empty the message — omit `message` to regenerate the reply instead");
    } else {
      // An edit: the message goes with its answer, and the loop appends the
      // new one.
      cutFrom = opts.editOfMessageId;
    }
  } else if (opts.generation === "continue") {
    // There must be a reply to extend. Refused here so the affordance's
    // backstop is a clean error rather than a run that fails on its first step
    // (059 FR-022a); a client gates the button, this gates the endpoint.
    const messages = await loadConversationMessages(opts.conversationId);
    const last = messages.at(-1);
    if (!last || last.role !== "assistant") {
      throw new RunRequestError("nothing to extend: the last message is not an assistant reply");
    }
    startingText = lastUserIndex(messages) === -1 ? "" : (messages[lastUserIndex(messages)].content ?? "");
  } else if (opts.generation === "draft") {
    startingText = opts.instruction ?? "";
  } else if (!opts.message?.trim() && !opts.attachments?.length) {
    // An ordinary reply needs something to reply TO: a message, or
    // attachments alone (an image-only turn). This is the ONE place that says
    // so — it used to be decided again, more strictly, in the route.
    throw new RunRequestError("conversationId, agentId and message (or attachments) are required — unless this is a regenerate (editOfMessageId) or a generation (continue, draft)");
  }

  // THE cut (059 FR-020, FR-021), so an edit-resubmit is reported to whoever
  // observes cuts — an item cleaning up after the reply it replaces — exactly
  // as every other cut is. The loop used to slice its in-memory copy instead,
  // a second cut path that told no one. `refuse`: the old run was settled
  // above, so a run here now is a new one, and replacing it is not this
  // request's to decide.
  //
  // A regenerate's cut KEEPS the reply it removes, as a version of the same
  // turn (064 FR-001) — inside the cut, so there is still one cut path.
  let alternatives: AlternativesIndex | undefined;
  if (cutFrom) {
    alternatives = (await truncateAt(opts.conversationId, cutFrom, { ifRunning: "refuse", ...(regenerate ? { keep: "alternative" as const } : {}) })).alternatives;
  } else if (opts.editOfMessageId) {
    // A regenerate of a turn with no reply makes no cut; its versions (a
    // regenerate that was stopped with nothing kept) still go to the viewer.
    alternatives = await loadConversationAlternatives(opts.conversationId);
  }

  // Asked to be spoken, the run is CLAIMED only while voice output is on; with
  // it off, nobody will speak it and its messages settle `not-spoken` at its
  // end like any unclaimed run's (061 FR-009). Read before the run exists, so
  // a config that cannot be read refuses the request cleanly.
  if (opts.workContext !== undefined && opts.generation !== "draft") {
    const { validateWorkContext, setConversationWorkContext, InvalidWorkContextError } = await import("@/lib/agent/work-context");
    const { getConversationActiveFeatureBranch } = await import("@/lib/agent/conversations-server");
    let ctx;
    try {
      ctx = await validateWorkContext(opts.workContext, await getConversationActiveFeatureBranch(opts.conversationId));
    } catch (err) {
      if (err instanceof InvalidWorkContextError) throw new RunRequestError(err.message);
      throw err;
    }
    await setConversationWorkContext(opts.conversationId, ctx, { createWith: { agentId: opts.agentId } });
  }

  const voiceOn = (await loadVoiceConfig()).voiceOutput !== "off";
  const claimSpeech = opts.speak === true && voiceOn;
  // The conversation's voice (066 ADR-4), read ONCE, beside it: this run is
  // taught that voice's engine's cues and spoken in it, whatever the voice
  // becomes while it runs — a change applies to the next reply. Before the run
  // exists, so a damaged voice refuses the start cleanly. With output off,
  // nothing is spoken or taught, so it is not read.
  const voice = voiceOn ? await getConversationVoice(opts.conversationId) : null;

  const run = manager.create(opts.conversationId, opts.agentId, { claimsConversation: opts.generation !== "draft" });
  manager.emit(run, {
    type: "run_started",
    conversationId: opts.conversationId,
    agentId: opts.agentId,
    // Where the transcript was CUT, so every viewer cuts its copy there: the
    // edited message for an edit, the old reply for a regenerate (which keeps
    // the user's message — cut from it, a page dropped the message until the
    // loop re-sent it). No cut, no field.
    ...(cutFrom ? { truncatedFromMessageId: cutFrom } : {}),
    ...(alternatives ? { alternatives } : {}),
  });

  // Build directly into run.tools (not a separate local object) so it's the
  // SAME reference the loop reads every step below — later, addSurfaceTools
  // can extend this run's tool set mid-run (e.g. a window opened during this
  // very run) and the next step picks it up immediately.
  Object.assign(run.tools, assistantTools());
  manager.addSurfaceTools(run, opts.surfaceTools ?? []);

  const [gate, timeoutMs, maxSteps] = await Promise.all([gateFor(opts.agentId, { conversationId: opts.conversationId }), toolTimeoutMs(), getMaxAgentSteps()]);
  run.toolTimeoutMs = timeoutMs;
  await addSurfaceAgentsWithBackstop(run, opts.surfaceAgents ?? []);

  // The run's hooks, chosen by the one selection function (057 FR-006): the
  // sets whose scope applies to a chat run in this conversation, then the
  // per-run sets. Each is a named set with its own time limit, so a failure or
  // timeout is reported naming it (055 D-1).
  const hooks = await selectRunHooks({
    runId: run.id,
    conversationId: opts.conversationId,
    agentId: opts.agentId,
    runKind: "chat",
    ...(opts.generation ? { generation: opts.generation } : {}),
    perRun: opts.hooks,
    signal: run.abort.signal,
  });

  // Every chat run's messages settle their speech exactly once (061 FR-007).
  const claimId = trackRunSpeech(run, hooks.context, { claim: claimSpeech });

  logger().log({
    level: "info",
    component: "assistant.run",
    conversation: opts.conversationId,
    msg: "run started",
    data: { runId: run.id, agentId: opts.agentId, edit: !!opts.editOfMessageId },
  });

  // The LEASE (063 FR-007). A draft takes none: it persists nothing, and a
  // lease is a claim about writing (059 FR-022).
  const lease: RunLease | null = opts.generation === "draft" ? null : await acquireRunLease(opts.conversationId);

  run.done = (async () => {
    try {
      // The conversation's reasoning override (065 FR-006), read ONCE per run:
      // it is a property of the run, like its sampling, and a value re-read
      // per step could change under a reply in flight.
      //
      // Read INSIDE the run rather than before it, deliberately. A damaged
      // conversation file must FAIL THE RUN — which leaves the transcript
      // untouched and tells the user — not throw out of `startAssistantRun`,
      // where the caller gets an exception instead of a run and the route
      // answers 500 (tests/assistant/conversation-store-unreadable.test.ts).
      const reasoningEffort = await getConversationReasoningEffort(opts.conversationId);
      const result = await runAgentLoop(
        {
          runId: run.id,
          conversationId: opts.conversationId,
          agentId: opts.agentId,
          signal: run.abort.signal,
          emit: (e) => manager.emit(run, e),
          // e2e runs (BOS_E2E_SCRIPTED=1 + an "@@e2e {…}" message) use a scripted
          // provider for determinism; everything else uses the real model.
          streamTurn: e2eScriptedTurn(startingText ?? "") ?? streamModelTurn,
          // 041-tool-groups: the gate + tool map go in so the "## Tool groups"
          // block reflects what THIS run can actually call. `run.tools` is the
          // same reference the loop reads, so a surface tool added mid-run is
          // already accounted for when the block is composed.
          // The BLOCKS, not the joined string (060 FR-003): the loop joins them
          // when no hook provides a prompt, and hands them to the provider by
          // name when one does.
          composeSystem: () => composeInstructionBlocks(opts.agentId, { gate, tools: run.tools }, { spoken: true, voice, conversationId: opts.conversationId }),
          ...(opts.sampling ? { sampling: opts.sampling } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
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
        {
          ...(opts.message === undefined
            ? {}
            : { userMessage: { content: opts.message, attachments: opts.attachments } }),
          editOfMessageId: opts.editOfMessageId,
          ...(opts.generation ? { generation: opts.generation } : {}),
          ...(opts.instruction === undefined ? {} : { instruction: opts.instruction }),
          ...(opts.keepPartialOnStop ? { keepPartialOnStop: true } : {}),
        },
      );
      manager.finish(run, result.reason, result.error, result.failure);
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
    } finally {
      // Released on EVERY exit — completed, cancelled, errored. A process that
      // DIES never gets here, which is why the lease also heartbeats: that is
      // the layer a `finally` cannot be.
      if (lease) await releaseRunLease(lease);
    }
  })();

  return { run, steered: false, claimId, voice: claimId ? voice : null };
}
