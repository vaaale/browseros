// The server-owned agent loop (framework-free — every dependency is injected,
// so tests drive it with a scripted provider and an in-memory store).
//
// Contract highlights (docs/plans/2026-07-11-assistant-v2-server-runs.md):
//   - the loop is the ONLY writer of the conversation transcript;
//   - the persisted transcript NEVER contains unanswered tool calls: on stop,
//     the in-flight call and every not-yet-started sibling settle as
//     "Cancelled by user." before run_finished{cancelled};
//   - a stop DURING a model turn discards that partial turn entirely (user
//     decision 2026-07-11) — the transcript ends at the last completed message;
//   - every tool failure (throw, timeout, no client attached) reaches the model
//     as an in-band `Error: <tool>: …` tool result — runs never die of tools;
//   - a turn whose TEXT contains leaked tool-call markup is retried (bounded)
//     instead of being persisted (replaces the client-side ToolCallRetry).

import type { ChatMessage, ToolCallRef, Attachment } from "./messages";
import { newMessageId, stamped, deriveRevealedIds } from "./messages";
import type { RunEventInput, RunFailure } from "./run-events";
import type { AssistantTool, ToolDeclaration, ToolGateConfig, ToolContext, ToolExecuteResult } from "./tools";
import { isToolOffered, visibleTools } from "./tools";
import { underCeiling, type RunToolPolicy } from "./tool-policy";
import { toolError } from "@/lib/agent/tool-kernel";
import type { FrontendOutcome } from "./run-manager";
import { bindHooks, suppressedCueNames, TurnFailedByHookError, type ScopedHooks, type CompactionRequest } from "./hooks";
import { joinBlocks, literalBlocks, type InstructionBlocks } from "@/lib/agent/instructions";
import type { ContextInjection } from "./turn/injections";
import { beginTurn, type TurnPipeline } from "./turn/pipeline";
import { resolveSampling, type Sampling } from "@/lib/agent/sampling";
import type { ReasoningEffort } from "@/lib/agent/reasoning";
import type { TurnRecorder } from "@/lib/agent/model-call/record";
import { logger } from "@/lib/logging";
import { CueFilter, separateCues, renderWithCues, type CueChunk } from "@/lib/cues/cues";
import { addUsage, type TokenUsage } from "@/lib/agent/model-call/usage";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { withoutNested } from "@/lib/agent/nested-events";

export interface TurnToolCall {
  id: string;
  name: string;
  /** Raw JSON argument string as produced by the provider. */
  arguments: string;
}

export interface TurnResult {
  text: string;
  toolCalls: TurnToolCall[];
  /** Provider-reported usage for this turn, when the provider reports it. */
  usage?: TokenUsage;
}

/** A message as the MODEL sees it. Only the model's context is built this
 *  way — the transcript, the events and every other reader keep the stored
 *  message as it is.
 *  - A tool result without its nested payload (`withoutNested`): a
 *    delegation's report, not the 2 MB card tree that overflowed the context
 *    and got the report itself blanked by compaction (bos-bosin, 2026-11-26).
 *  - An assistant message with its speech cues back inline, exactly as it
 *    wrote them (054 FR-004), so its habits stay consistent turn to turn. */
function forModel(m: ChatMessage, suppressed: ReadonlySet<string> = EMPTY_SUPPRESSION): ChatMessage {
  if (m.role === "tool") {
    const content = typeof m.content === "string" ? withoutNested(m.content) : m.content;
    if (m.mcpUi) {
      const message = { ...m, content };
      delete message.mcpUi;
      return message;
    }
    return content === m.content ? m : { ...m, content };
  }
  if (m.role !== "assistant" || !m.cues?.length) return m;
  const { cues, ...rest } = m;
  // 060 FR-020: a set may declare cue names it does not want replayed. The
  // filter is HERE, where the model's view is rendered, and nowhere else — the
  // stored message keeps every cue it was written with, so switching the set
  // off restores them with no migration. Suppression is a view, not an edit.
  const replayed = suppressed.size ? cues.filter((c) => !suppressed.has(c.name)) : cues;
  if (!replayed.length) return { ...rest, content: m.content ?? "" };
  return { ...rest, content: renderWithCues(m.content ?? "", replayed) };
}

const EMPTY_SUPPRESSION: ReadonlySet<string> = new Set();

export type StreamTurn = (opts: {
  system: string;
  messages: ChatMessage[];
  /** Context for THIS turn only (060 FR-010), computed by the loop BEFORE
   *  compaction so its size can be reserved, and inserted by the callee AFTER
   *  compaction so it cannot be dropped. Never persisted. */
  injections?: ContextInjection[];
  /** Where the turn record goes (060 FR-013/FR-014). The loop builds it from
   *  the run's observer hooks; a caller with none passes nothing and the call
   *  records nothing. */
  recorder?: TurnRecorder;
  /** The run's sampling, already merged (060 FR-016a). */
  sampling?: Sampling;
  /** How hard this run asks the model to think (065 FR-006) — the
   *  conversation's own override, or nothing, in which case the model call
   *  falls through to the provider default. */
  reasoningEffort?: ReasoningEffort;
  /** The run's cap on output tokens (a `runOptions` provider's); the turn
   *  keeps the provider's budget as the ceiling. */
  maxOutputTokens?: number;
  /** THE compactor for this run (060 FR-021), as the hooks selected it. */
  compact?: (request: CompactionRequest) => Promise<ChatMessage[] | undefined>;
  /** This run persists nothing (059 FR-022), so neither may the compactor. */
  draft?: boolean;
  /** This turn's step sequencer, started by the loop (060 FR-001, T022a): the
   *  callee's steps are ordered against the loop's, across the three layers a
   *  turn actually spans. */
  turn?: TurnPipeline;
  tools: ToolDeclaration[];
  signal: AbortSignal;
  onDelta: (d: { kind: "text" | "reasoning"; messageId: string; delta: string }) => void;
  messageId: string;
  /** For server-side compaction keyed by conversation (empty in unit tests). */
  conversationId: string;
  /** Run identifier sent as X-Correlation-Id on every LLM API call so individual
   *  model turns are traceable in provider dashboards / observability tools. */
  runId: string;
  /** 025-agent-delegation-v2: optional model-name override (e.g. a named
   *  agent's `model` field) — same provider/apiKey/baseUrl, different model
   *  string. Undefined for the primary run and for ephemeral/surface agents. */
  model?: string;
  /** Spec 056: the reply was cut at the output budget and is being continued
   *  into the same message. */
  onContinuation?: (c: { continuation: number; of: number; budget?: number }) => void;
}) => Promise<TurnResult>;

export interface AgentLoopIO {
  /** Load the sanitized transcript (empty array for a fresh conversation). */
  loadMessages(): Promise<ChatMessage[]>;
  /** Replace the transcript (single-writer; used for truncate + every append). */
  saveMessages(messages: ChatMessage[]): Promise<void>;
}

export interface AgentLoopDeps {
  runId: string;
  conversationId: string;
  agentId: string;
  signal: AbortSignal;
  emit: (e: RunEventInput) => void;
  streamTurn: StreamTurn;
  /** Where this run's system prompt comes from, BEFORE any hook (060 FR-003).
   *
   *  Two shapes, because two genuinely exist: BOS composes from named blocks
   *  (`composeInstructionBlocks`), while an ephemeral delegation carries a
   *  literal prompt that was never composed. A provider is handed blocks
   *  either way — see `literalBlocks` — but only a composed source is joined,
   *  so a literal prompt keeps its exact bytes. */
  composeSystem: () => Promise<string | InstructionBlocks>;
  tools: Record<string, AssistantTool>;
  gate: ToolGateConfig;
  io: AgentLoopIO;
  /** Dispatch a frontend tool call and await result/timeout/cancel. */
  awaitFrontendResult: (callId: string, timeoutMs: number) => Promise<FrontendOutcome>;
  /** 049-chat-steering FR-004 — take everything the run's inbox has collected
   *  since the last call, in arrival order. Mirrors `awaitFrontendResult`: the
   *  queue itself lives in the RunManager; the loop only owns when it lands in
   *  the transcript. Absent in tests/callers that never steer. */
  drainInjections?: () => ChatMessage[];
  /** Same, for the LAST drain: returns the remainder and refuses further
   *  injections atomically, so nothing can be accepted after the loop has no
   *  drain left to deliver it (FR-010). */
  closeInjections?: () => ChatMessage[];
  /** Sampling the RUN asked for (the POST body). Merged with a `runOptions`
   *  provider's defaults, run body winning per parameter (060 FR-016a). */
  sampling?: Sampling;
  /** The conversation's reasoning override (065), read ONCE where the run
   *  started — a property of the run, like its sampling, not something asked
   *  again per step where it could change mid-reply. */
  reasoningEffort?: ReasoningEffort;
  maxSteps: number;
  /** Total timeout for server tools / await budget for frontend tools. Server
   *  tool progress events reset the deadline (idle semantics for streamers). */
  toolTimeoutMs: number;
  leakRetryLimit?: number;
  /** The run's hooks and the context they run under, as the one selection
   *  function chose them (`selectRunHooks`, run-hooks.ts). Every product
   *  starter passes them (tests/assistant/one-hook-selection.test.ts); absent
   *  only in the loop's own unit tests, where no hook runs. */
  hooks?: ScopedHooks;
  /** Nested-delegation depth (025-agent-delegation-v2): 0 for the primary run,
   *  threaded through to every server tool's ToolContext so agent_delegate/
   *  dev_delegate can enforce a depth guard uniformly. */
  delegationDepth?: number;
  /** Ceiling on how many `parallelSafe` tool calls run concurrently in one
   *  batch. Bounds resource use when a model emits a large fan-out (10 web
   *  fetches, 8 sub-agent delegations) — without it a single turn could open
   *  arbitrarily many sockets/sub-runs at once. */
  maxParallelTools?: number;
  /** The limits the run's caller set (`RunToolPolicy`, ./tool-policy.ts):
   *  enforced here — the gate narrowed to its ceiling, a vetoed call refused —
   *  and put on every server tool's context, so a delegation inherits it. */
  toolPolicy?: RunToolPolicy;
}

export interface AgentLoopInput {
  /** Absent ONLY together with `editOfMessageId`, or with a `generation`:
   *  a content-less edit-resubmit answers the named message again, and a
   *  continue/draft appends no user message at all (059 FR-022, FR-023). */
  userMessage?: { content: string; id?: string; attachments?: Attachment[] };
  /** What this run PRODUCES, as opposed to how a message is delivered
   *  (`mode`, 049). Absent is an ordinary reply (059 FR-022).
   *    - "continue": extend the last assistant message; no user message, no tools.
   *    - "draft":    stream to the caller, persist nothing, no tools. */
  generation?: "continue" | "draft";
  /** The one-off question a `draft` answers. Never persisted. */
  instruction?: string;
  /** Keep a partial reply when this run is stopped mid-turn (059 FR-024).
   *  Absent keeps the 2026-07-11 behaviour: the partial is discarded. */
  keepPartialOnStop?: boolean;
  /** Edit-resubmit: must identify the LAST user message; the transcript is
   *  truncated from it (inclusive) before the new message is appended. */
  editOfMessageId?: string;
}

const LEAK = /<tool_call\b|<\/tool_call>|<function\s*=|<\|tool[_ ]?call\|>/i;

export const STEP_LIMIT_TEXT = (maxSteps: number) =>
  `Reached the step limit (${maxSteps} steps) before finishing. Partial changes may already be applied — review what was done and continue with a focused follow-up rather than restarting from scratch.`;

const CANCELLED_RESULT = "Cancelled by user.";

/** Default ceiling on concurrent parallel-safe tool calls (see maxParallelTools). */
export const DEFAULT_MAX_PARALLEL_TOOLS = 6;


interface CallOutcome {
  result: string;
  attachments?: Attachment[];
  mcpUi?: ToolExecuteResult["mcpUi"];
}

/** A call the loop will run, or the in-band answer refusing it. */
type Admission = { tool: AssistantTool } | { refused: string };

/**
 * Group a turn's tool calls into execution batches.
 *
 * A batch is a maximal run of ADJACENT calls whose tools opted into
 * `parallelSafe`, capped at `maxParallel`. Anything else is a batch of one.
 *
 * Adjacency is the safety property that makes this sound: relative order is
 * never changed, so a write can never be reordered around a read. Given
 * [read, read, write, read] the batches are [read, read], [write], [read] —
 * the two leading reads overlap, but the write still happens strictly after
 * them and the trailing read strictly after the write. Grouping every safe
 * call in the turn regardless of position would break exactly that.
 *
 * Exported for tests.
 */
export function batchToolCalls(
  calls: TurnToolCall[],
  tools: Record<string, AssistantTool>,
  maxParallel: number,
): TurnToolCall[][] {
  const limit = Math.max(1, maxParallel);
  const batches: TurnToolCall[][] = [];
  let current: TurnToolCall[] = [];
  const flush = () => {
    if (current.length) batches.push(current);
    current = [];
  };
  for (const call of calls) {
    // An unknown tool is never parallel-safe — it resolves to an in-band error,
    // and keeping it sequential keeps the "unknown tool" path exactly as it was.
    if (tools[call.name]?.parallelSafe !== true) {
      flush();
      batches.push([call]);
      continue;
    }
    current.push(call);
    if (current.length >= limit) flush();
  }
  flush();
  return batches;
}

/** What the model is told when a server tool's idle timeout fires — the loop
 *  has just aborted the call's signal. Whether the work goes on after that is
 *  the tool's to say (`AssistantTool.stopsOnAbort`), and the message must be
 *  true either way: telling a real model that a cancelled image generation
 *  "may still be running" made it retry the call twice (T105). */
function timedOutResult(tool: Pick<AssistantTool, "name" | "stopsOnAbort">, timeoutMs: number): string {
  const within = `no result within ${Math.round(timeoutMs / 1000)}s`;
  if (tool.stopsOnAbort === true) {
    return toolError(
      tool.name,
      `${within} (Settings → Tools → Tool call timeout), so BOS stopped the call`,
      "it was cancelled and does not continue; do not retry it automatically: tell the user it ran past the time limit, and retry only if they ask",
    );
  }
  return toolError(tool.name, within, "the operation may still be running server-side; check its status before retrying");
}

/** A call's arguments as the object a server tool receives: arguments that
 *  are not a JSON object reach it as {} — a schema-validated tool then reports
 *  its own validation error. */
function argsOf(call: TurnToolCall): Record<string, unknown> {
  const args = call.arguments ? parseJsonOrUndefined(call.arguments) : {};
  return args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
}

/** Run a server tool with kernel guarantees: always settles, in-band errors,
 *  idle-aware timeout (progress events push the deadline).
 *
 *  025-agent-delegation-v2: `tool.execute()` is handed a PER-CALL abort signal
 *  (`callAbort.signal`), not the bare run signal — it aborts on either the
 *  run's real cancellation OR this call's own idle-timeout firing. Without
 *  this, a tool whose execute() runs a long nested operation (e.g. a
 *  delegation's inner loop) would keep running detached after this function
 *  already settled with an in-band timeout error to the model. */
async function runServerTool(
  tool: AssistantTool,
  input: Record<string, unknown>,
  ctx: Omit<ToolContext, "onEvent" | "elicit">,
  timeoutMs: number,
  onProgress: (event: unknown) => void,
  awaitFrontendResult: (callId: string, timeout: number) => Promise<FrontendOutcome>,
  emitEvent: (e: RunEventInput) => void,
): Promise<string | ToolExecuteResult> {
  if (!tool.execute) return toolError(tool.name, "tool has no server executor", "this is a BOS bug");
  const callAbort = new AbortController();
  return await new Promise<string | ToolExecuteResult>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout>;
    const settle = (result: string | ToolExecuteResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => {
      callAbort.abort();
      settle(CANCELLED_RESULT);
    };
    const armTimer = () => {
      // A settled call has no idle timer. Progress can still arrive after it
      // settled — a nested delegation forwards its own cancellation once the
      // abort reaches it — and re-arming here then fired a SECOND timeout for
      // a call that was already over (a duplicate "timed out" record and a
      // second abort).
      if (done) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        logger().log({
          level: "warn",
          component: "assistant.tools",
          conversation: ctx.conversationId,
          msg: "server tool timed out",
          data: {
            conversationId: ctx.conversationId,
            agentId: ctx.agentId,
            tool: tool.name,
            timeoutMs,
          },
        });
        callAbort.abort();
        settle(timedOutResult(tool, timeoutMs));
      }, timeoutMs);
      timer.unref?.();
    };
    armTimer();
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    const onEvent = (event: unknown) => {
      armTimer();
      onProgress(event);
    };
    // Inline elicitation: emits a frontend tool_call to the NDJSON stream,
    // then waits for the user's response exactly like the loop does for a
    // real frontend tool. Re-arms the idle timer so a slow user response
    // does not trigger the server-tool timeout.
    const elicit = async (toolName: string, args: Record<string, unknown>): Promise<string> => {
      const elicitCallId = newMessageId();
      onEvent({ type: "elicitation_started", tool: toolName }); // re-arm timer
      emitEvent({ type: "tool_call", callId: elicitCallId, name: toolName, args: JSON.stringify(args), execution: "frontend" });
      const outcome = await awaitFrontendResult(elicitCallId, timeoutMs);
      if (outcome.kind === "result") return outcome.result;
      throw new Error(outcome.kind === "timeout" ? "elicitation timed out" : "cancelled by user");
    };
    tool
      .execute!(input, { ...ctx, signal: callAbort.signal, onEvent, elicit })
      .then((out) => settle(out))
      .catch((e) => settle(toolError(tool.name, (e as Error).message)));
  });
}

export interface AgentLoopResult {
  reason: "completed" | "cancelled" | "error" | "max_steps";
  error?: string;
  /** A hook failed the run: which, and why, as fields (067 FR-004). */
  failure?: RunFailure;
  /** Token usage summed across every model turn in this run (031-self-healing
   *  ADR-5). `undefined` when no turn reported any — never a fabricated 0. */
  usage?: TokenUsage;
}

export async function runAgentLoop(deps: AgentLoopDeps, input: AgentLoopInput): Promise<AgentLoopResult> {
  const { signal, emit } = deps;
  // A DRAFT persists nothing (059 FR-022). Rather than guard each of the
  // loop's save sites — and rely on the next one to remember — the writer
  // itself becomes inert, so "a draft leaves no trace" is true by construction
  // however the loop exits.
  const io: AgentLoopIO =
    input.generation === "draft" ? { ...deps.io, saveMessages: async () => undefined } : deps.io;
  const hooks = bindHooks(deps.hooks);
  // The turn record's sink (060 FR-013/FR-014): the run's observer hooks,
  // behind the narrow interface the model call takes. `undefined` when no set
  // observes, so a call with no observers does no work — and so that
  // "recording" and "someone is watching" cannot drift apart.
  const observed = deps.hooks?.sets.some((s) => s.hooks.onModelRequest || s.hooks.onModelResponse) ?? false;
  const recorder: TurnRecorder | undefined = observed
    ? { request: (r) => hooks.onModelRequest(r), response: (r) => hooks.onModelResponse(r) }
    : undefined;
  // Accumulated across every completed model turn, so the run's total is
  // available on EVERY exit path (completed, cancelled, error, max_steps) —
  // a cancelled run still cost what it cost (031-self-healing ADR-5).
  let runUsage: TokenUsage | undefined;

  // Hoisted out of the try: the finish path below flushes any still-queued
  // steering message into these, on EVERY exit (completed, cancelled, error,
  // max_steps) — see absorbInjections.
  let messages: ChatMessage[] = [];
  let contextMessages: ChatMessage[] = [];
  /** A draft's instruction: given to the MODEL, never to the transcript. */
  let contextOnlyInstruction: ChatMessage | undefined;

  /**
   * 049-chat-steering FR-004/FR-005 — move everything the run's inbox has
   * collected into the transcript as PLAIN user messages (no wrapper), in
   * arrival order, and persist.
   *
   * Called at the top of each step, which is what makes replay deterministic:
   * wherever in the previous step a message actually arrived, it lands after
   * that step's last SETTLED tool result and before the next model turn, so the
   * transcript reads the same way every time regardless of timing. It is
   * appended to `contextMessages` too — that is how the model sees the
   * correction on its very next turn without the run restarting.
   *
   * No `message` event: `injected_message` already went out at enqueue
   * (ADR-4), and re-emitting would render it twice for a live viewer.
   */
  const absorbInjections = async (drain: (() => ChatMessage[]) | undefined): Promise<boolean> => {
    const queued = drain?.() ?? [];
    if (queued.length === 0) return false;
    messages = [...messages, ...queued];
    contextMessages = [...contextMessages, ...queued];
    await io.saveMessages(messages);
    return true;
  };

  // The final flush happens exactly once, whichever exit path gets there first
  // (and before onRunFinished, so a hook sees the real final transcript).
  let inboxFlushed = false;
  // Guards the finish-path flush: until the transcript has actually been read,
  // `messages` is an empty placeholder, and saving it would REPLACE the
  // conversation on disk with just the injections (io.saveMessages is a
  // whole-file write). A run that dies in io.loadMessages must leave the file
  // untouched.
  let transcriptLoaded = false;
  const finish = async (r: AgentLoopResult): Promise<AgentLoopResult> => {
    if (!inboxFlushed && transcriptLoaded) {
      inboxFlushed = true;
      // FR-010: a steer that arrived after the last step boundary is NOT lost —
      // it becomes an ordinary queued user message at the end of the transcript
      // (a settled tail, so a reload never reads it as an interrupted turn).
      await absorbInjections(deps.closeInjections ?? deps.drainInjections);
    }
    await hooks.onRunFinished({ reason: r.reason, error: r.error, ...(r.failure ? { failure: r.failure } : {}) });
    return runUsage ? { ...r, usage: runUsage } : r;
  };

  try {
    // ── Transcript entry: (truncate +) append the user message, atomically. ──
    messages = await io.loadMessages();
    transcriptLoaded = true;
    let userMessage: ChatMessage | undefined;
    if (input.generation) {
      // Neither kind starts from a new user message. A continue extends what
      // is already there; a draft's instruction is context, not transcript.
      if (input.generation === "draft" && input.instruction) {
        contextOnlyInstruction = { id: newMessageId(), role: "user", content: input.instruction };
      }
    } else if (input.editOfMessageId && !input.userMessage) {
      // CONTENT-LESS edit-resubmit (059 FR-023): answer that same message
      // again. It keeps its id, content, createdAt and attachments — a
      // regenerate is not an edit, and re-creating the user's message under a
      // new id orphaned everything that pointed at the old one.
      //
      // The cut has already happened, through truncateAt (start-run.ts), so
      // the message is the LAST one. The loop does not cut: a slice here was a
      // second cut path that told no observer. Anything after it now is a
      // write this run did not expect, and answering past it would hide it.
      const last = messages.at(-1);
      if (last?.id !== input.editOfMessageId) {
        throw new Error(`Message ${input.editOfMessageId} is not the last message of this conversation; it changed after the cut.`);
      }
      userMessage = last;
    } else {
      // An edit-resubmit's cut (the edited message and what followed it) was
      // made by truncateAt before this run started; the new message is
      // appended like any other.
      userMessage = stamped({
        id: input.userMessage!.id ?? newMessageId(),
        role: "user",
        content: input.userMessage!.content,
        ...(input.userMessage!.attachments?.length ? { attachments: input.userMessage!.attachments } : {}),
      });
      messages = [...messages, userMessage];
    }
    await io.saveMessages(messages);
    if (userMessage) emit({ type: "message", message: userMessage });

    // PREPARE (067 FR-002, ADR-3): once per run, after the message is saved —
    // the preparation is FOR it — and before anything composes the prompt,
    // because every later hook may use what was prepared. Not per step: what
    // is prepared (an index, a warm cache) is the run's. A failure throws
    // TurnFailedByHookError and fails the run below; a Stop, the run's stop.
    if (signal.aborted) return finish({ reason: "cancelled" });
    await hooks.prepareTurn(messages, (e) => emit({ type: "turn_preparing", set: e.set, ...(e.text !== undefined ? { text: e.text } : {}) }));

    // The model's view. `messages` stays the canonical transcript for every
    // io.saveMessages call; anything a hook adds for the model goes in through
    // `injectContext` below, which cannot reach this array (060 FR-011).
    // The suppressed names for THIS run, from the sets the selection kept —
    // declarative, so there is nothing to ask per turn (060 FR-020).
    // An error card (`error: true`) is the UI's — the provider's failure, with
    // Retry — never something the model said: shown back to it, the next turn
    // read "400 context length exceeded" as the model's own earlier reply
    // (tests/assistant/error-card-not-model-input.test.ts).
    const suppressedCues = suppressedCueNames(deps.hooks?.sets);
    contextMessages = messages.filter((m) => !m.error).map((m) => forModel(m, suppressedCues));
    if (contextOnlyInstruction) contextMessages = [...contextMessages, contextOnlyInstruction];

    // THE system prompt (060 FR-003, FR-004). BOS's composition is the default
    // implementation of the contract a provider replaces, not a special case
    // beside it: compose the blocks, offer them, and join them ourselves only
    // if nobody else did.
    //
    // `??`, not `||`: a provider's `""` is a deliberately empty prompt and must
    // not fall back to BOS's, while `undefined` is "not mine" and must.
    const source = await deps.composeSystem();
    const provided = await hooks.composeSystemPrompt(
      typeof source === "string" ? literalBlocks(source) : source,
    );
    let system = provided ?? (typeof source === "string" ? source : joinBlocks(source));
    const extra = await hooks.extendSystemPrompt();
    // Once per run, not per turn: sampling is a property of the run, and
    // asking a provider again each step would let it change mid-reply. The
    // run body wins PER PARAMETER, so a provider's defaults stand for
    // everything the run did not name (FR-016a).
    const options = await hooks.runOptions();
    const sampling = resolveSampling(options?.sampling, deps.sampling);
    const maxOutputTokens = options?.maxOutputTokens;
    if (extra?.trim()) system += `\n\n${extra.trim()}`;
    // The caller's ceiling, once for the run: what visibleTools offers and what
    // admit lets run are both read from this gate (057 Q-3).
    const gate = deps.toolPolicy ? underCeiling(deps.gate, deps.toolPolicy) : deps.gate;
    let leakRetries = 0;
    const leakRetryLimit = deps.leakRetryLimit ?? 2;

    for (let step = 0; step < deps.maxSteps; step++) {
      if (signal.aborted) return finish({ reason: "cancelled" });
      emit({ type: "step_started", step });

      // 049 FR-004: fold in anything steered into this run since the last step,
      // BEFORE the model turn — so the correction is in the context the very
      // next turn reads, and the run continues rather than restarting (FR-005).
      await absorbInjections(deps.drainInjections);

      // Visibility is re-derived per step so tools revealed by the previous
      // step's find_tools become callable now.
      const revealed = deriveRevealedIds(messages);
      // A continue is a text completion and a draft is a question: neither is
      // a turn that may ACT, so neither is offered tools (059 FR-022).
      const declarations = input.generation ? [] : visibleTools(deps.tools, gate, revealed);

      // ── Model turn (streamed). A stop here discards the partial turn. ──
      const messageId = newMessageId();
      let reasoningBuf = "";
      // The raw text this turn streamed (cues still inline): kept if the turn
      // fails, because the user already watched it (spec 056 FR-004).
      let shownText = "";
      // 054: speech cues are separated from the text HERE, where it enters
      // BOS, so every text_delta and every `content` downstream is clean.
      const cueFilter = new CueFilter();
      // Cues go out BEFORE the text of the same chunk: their offsets are known
      // already, and a viewer that renders between the two events must never
      // see text whose delivery cue has not arrived (the voice would speak it
      // with the wrong delivery).
      const emitText = (chunk: CueChunk) => {
        for (const cue of chunk.cues) emit({ type: "cue", messageId, ...cue });
        if (chunk.text) emit({ type: "text_delta", messageId, delta: chunk.text });
      };
      // Steps 7 and 9 of the turn: the record of what was SENT and what came
      // back. Built once per run from the run's observer hooks, and absent
      // when no set observes — so a call with no observers does no work and
      // allocates nothing (060 FR-013, FR-014).
      // THE turn (060 FR-001, T022a). Steps 1-3 are the loop's; the rest are
      // `model-turn.ts`'s and the converters', through the same sequencer —
      // which is what makes the order a runtime fact across all three layers
      // rather than three separate good intentions.
      const steps = beginTurn();
      await steps.step("transcript", async () => undefined);
      // The cue filter already ran when each message entered `contextMessages`
      // (forModel). Marked here because this is where that view is
      // final: a filter added after this point would be filtering something
      // the next step has already measured (FR-020).
      await steps.step("cue-replay", async () => undefined);
      // COMPUTED here, per turn of a multi-step run — a hook that injects the
      // time, or what a tool just changed, must be asked again each turn — and
      // before compaction, which reserves their size. They are INSERTED after
      // it, so compaction cannot drop them (FR-015).
      const injections = await steps.step("injections-computed", () => hooks.injectContext(contextMessages));
      // A Stop during the injections ends the run here: no model request.
      if (signal.aborted) return finish({ reason: "cancelled" });

      let turn: TurnResult;
      try {
        turn = await deps.streamTurn({
          system,
          messages: contextMessages,
          injections,
          recorder,
          ...(sampling ? { sampling } : {}),
          ...(deps.reasoningEffort ? { reasoningEffort: deps.reasoningEffort } : {}),
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
          compact: hooks.compact,
          draft: input.generation === "draft",
          turn: steps,
          tools: declarations,
          signal,
          messageId,
          conversationId: deps.conversationId,
          runId: deps.runId,
          onDelta: (d) => {
            if (d.kind === "reasoning") {
              reasoningBuf += d.delta;
              emit({ type: "reasoning_delta", messageId: d.messageId, delta: d.delta });
            } else {
              shownText += d.delta;
              emitText(cueFilter.push(d.delta));
            }
          },
          onContinuation: (c) => emit({ type: "reply_continued", messageId, ...c }),
        });
      } catch (e) {
        if (signal.aborted) {
          // 059 FR-024: by default the partial turn is discarded — a recorded
          // user decision (2026-07-11, this file's header). With the option,
          // what the user already read is kept as the reply, cues separated
          // exactly as a completed turn's are. Nothing is kept when no text
          // arrived: an empty reply is not a reply.
          if (input.keepPartialOnStop) {
            emitText(cueFilter.end());
            const stopped = separateCues(shownText);
            if (stopped.content.trim()) {
              const partial: ChatMessage = stamped({
                id: messageId,
                role: "assistant",
                content: stopped.content,
                ...(stopped.cues.length ? { cues: stopped.cues } : {}),
                ...(reasoningBuf ? { reasoning: reasoningBuf } : {}),
              });
              messages = [...messages, partial];
              await io.saveMessages(messages);
              emit({ type: "message", message: partial });
            }
          }
          return finish({ reason: "cancelled" });
        }
        await hooks.onError(e as Error);
        // What the user already watched is kept as a normal message (under the
        // turn's id, which finalises the live stream), and the failure follows
        // it as the error card the UI renders with retry (spec 056 FR-004). Two
        // messages, not a flag on one: older code sharing data/ renders both
        // correctly. Neither carries tool calls, so the transcript stays settled.
        emitText(cueFilter.end());
        const shown = separateCues(shownText);
        const kept: ChatMessage[] =
          shown.content.trim() || reasoningBuf
            ? [stamped<ChatMessage>({
                id: messageId,
                role: "assistant",
                content: shown.content,
                ...(shown.cues.length ? { cues: shown.cues } : {}),
                ...(reasoningBuf ? { reasoning: reasoningBuf } : {}),
              })]
            : [];
        const errorText = (e as Error).message || "The model provider returned an error.";
        const errorMessage: ChatMessage = stamped({ id: kept.length ? newMessageId() : messageId, role: "assistant", content: errorText, error: true });
        messages = [...messages, ...kept, errorMessage];
        await io.saveMessages(messages);
        for (const message of [...kept, errorMessage]) emit({ type: "message", message });
        // The compactor runs inside the model call: a failure of it is a hook's,
        // and says so in fields (067 FR-004).
        return finish({ reason: "error", error: errorText, ...(e instanceof TurnFailedByHookError ? { failure: e.failure } : {}) });
      }
      if (signal.aborted) return finish({ reason: "cancelled" });
      // Whatever was held back as a possible cue is decided now.
      emitText(cueFilter.end());
      runUsage = addUsage(runUsage, turn.usage);

      // Leaked tool-call markup in TEXT (local inference servers): retry the
      // turn without persisting the broken one.
      if (turn.toolCalls.length === 0 && LEAK.test(turn.text) && leakRetries < leakRetryLimit) {
        leakRetries++;
        continue;
      }

      // ── Finalize + persist the assistant message. ──
      const toolCallRefs: ToolCallRef[] = turn.toolCalls.map((c) => ({
        id: c.id,
        type: "function",
        function: { name: c.name, arguments: c.arguments },
      }));
      const { content, cues } = separateCues(turn.text);
      let assistantMessage: ChatMessage;
      if (input.generation === "continue") {
        // Extend the reply in place: same id, same createdAt — it is the same
        // message, longer. Cue offsets index into `content`, so this turn's
        // cues must shift by what is already there; not shifting would
        // silently mis-time every cue after the join (059 §3.9).
        const at = messages.length - 1;
        const prior = messages[at];
        const shift = (prior.content ?? "").length;
        assistantMessage = {
          ...prior,
          content: (prior.content ?? "") + content,
          ...(prior.cues?.length || cues.length
            ? { cues: [...(prior.cues ?? []), ...cues.map((c) => ({ ...c, at: c.at + shift }))] }
            : {}),
          ...(reasoningBuf ? { reasoning: (prior.reasoning ?? "") + reasoningBuf } : {}),
        };
        messages = [...messages.slice(0, at), assistantMessage];
      } else {
        assistantMessage = stamped({
          id: messageId,
          role: "assistant",
          content,
          ...(cues.length ? { cues } : {}),
          ...(reasoningBuf ? { reasoning: reasoningBuf } : {}),
          ...(toolCallRefs.length ? { toolCalls: toolCallRefs } : {}),
        });
        messages = [...messages, assistantMessage];
      }
      // This run's OWN replies too: a tool step re-reads the reply before it,
      // and a cue suppressed from the transcript but present here would reach
      // the model by the back door (FR-020).
      contextMessages = [...contextMessages, forModel(assistantMessage, suppressedCues)];
      await io.saveMessages(messages);
      emit({ type: "message", message: assistantMessage });

      if (toolCallRefs.length === 0) {
        // Plugin hook: afterRun — plugins may inspect/modify the final response.
        await hooks.afterRun({ text: content, ...(cues.length ? { cues } : {}), toolCalls: turn.toolCalls });
        return finish({ reason: "completed" });
      }

      // ── Execute tool calls. Adjacent parallel-safe calls run CONCURRENTLY;
      // everything else runs one at a time exactly as it always did. Once the
      // assistant message is persisted, EVERY call gets an answer — execution,
      // in-band error, or "Cancelled by user." — before the loop can end. ──
      let cancelledMidTools = false;

      /** Whether a call may run — decided BEFORE it is announced, because the
       *  announcement is what a browser executes: a `tool_call` with execution
       *  "frontend" is dispatched by every attached browser (run-client.ts).
       *  A refused call is answered here, so it is announced as the server's. */
      const admit = async (call: TurnToolCall): Promise<Admission> => {
        const tool = deps.tools[call.name];
        const decision = await hooks.beforeToolCall(call);
        if (decision && decision.allow === false) {
          return { refused: toolError(call.name, `blocked${decision.reason ? `: ${decision.reason}` : " by policy"}`) };
        }
        if (!tool) {
          // The find_tools hint only for an agent that has find_tools (057 FR-017).
          const hint = gate.discovery !== false ? "use find_tools to discover available tools" : undefined;
          return { refused: toolError(call.name, "unknown tool", hint) };
        }
        // What the model may RUN is what it was OFFERED on this step (057 Q-3):
        // the one rule visibleTools applied, on the same revealed set. A name
        // the model knew from elsewhere — training, an old transcript, a
        // deferred tool nothing revealed yet — is not a grant.
        if (!isToolOffered(call.name, tool.execution, gate, revealed)) {
          return { refused: toolError(call.name, "not available to this agent") };
        }
        const veto = deps.toolPolicy?.refuse?.(call.name, argsOf(call));
        if (veto) return { refused: toolError(call.name, veto) };
        return { tool };
      };

      /** Run one admitted call to a settled result string. Never throws. */
      const executeCall = async (call: TurnToolCall, admission: Admission): Promise<CallOutcome> => {
        if ("refused" in admission) return { result: admission.refused };
        const { tool } = admission;
        if (tool.execution === "server") {
          // Arguments that are not a JSON object reach the tool as {} — a
          // schema-validated server tool then reports its own validation error.
          const parsed = argsOf(call);
          const serverOut = await runServerTool(
            tool,
            parsed,
            {
              signal,
              conversationId: deps.conversationId,
              agentId: deps.agentId,
              delegationDepth: deps.delegationDepth ?? 0,
              runId: deps.runId,
              ...(deps.toolPolicy ? { toolPolicy: deps.toolPolicy } : {}),
            },
            deps.toolTimeoutMs,
            (event) => emit({ type: "tool_progress", callId: call.id, event }),
            deps.awaitFrontendResult,
            emit,
          );
          return typeof serverOut === "string"
            ? { result: serverOut }
            : { result: serverOut.text, attachments: serverOut.attachments, mcpUi: serverOut.mcpUi };
        }
        const outcome = await deps.awaitFrontendResult(call.id, deps.toolTimeoutMs);
        return {
          result:
            outcome.kind === "result"
              ? outcome.result
              : outcome.kind === "timeout"
                ? toolError(
                    call.name,
                    `no client executed the tool within ${Math.round(deps.toolTimeoutMs / 1000)}s`,
                    "the user's browser may be closed; the task can continue without this tool or be retried later",
                  )
                : CANCELLED_RESULT,
        };
      };

      for (const batch of batchToolCalls(turn.toolCalls, deps.tools, deps.maxParallelTools ?? DEFAULT_MAX_PARALLEL_TOOLS)) {
        // Outcomes in ORIGINAL batch order (Promise.all preserves index), consumed
        // by the persistence loop below. `settled` tracks which calls have already
        // emitted their terminal event so each gets EXACTLY ONE (tool_result or
        // tool_cancelled) — the de-dup rule (ADR-1 / S2): settle-time is the single
        // terminal-emission authority; the trailing loop only persists and must not
        // re-emit, or a cancelled call would surface two terminal events.
        const outcomes: CallOutcome[] = [];
        const settled = new Set<string>();

        if (cancelledMidTools || signal.aborted) {
          // A stop landed before this batch started: never start the calls. Each
          // gets its terminal cancel now (promptly, not held for the batch — FR-004)
          // and is persisted in the original-order loop below.
          cancelledMidTools = true;
          for (const call of batch) {
            settled.add(call.id);
            emit({ type: "tool_cancelled", callId: call.id });
            outcomes.push({ result: CANCELLED_RESULT });
          }
        } else {
          // Admit the whole batch, then announce it before awaiting any of it:
          // the browser needs to see every frontend tool_call to dispatch them
          // together, and the UI shows them starting at once rather than
          // trickling. An admission that throws (a hook) refuses its call in
          // band, as executing it always did.
          const admissions = await Promise.all(
            batch.map((call) => admit(call).catch((e): Admission => ({ refused: toolError(call.name, (e as Error).message) }))),
          );
          batch.forEach((call, i) => {
            const admission = admissions[i];
            emit({
              type: "tool_call",
              callId: call.id,
              name: call.name,
              args: call.arguments,
              execution: "tool" in admission ? admission.tool.execution : "server",
            });
          });
          // 045 US1 (ADR-1): emit each call's terminal event AS IT SETTLES — in
          // completion order, which is what flips the client cards individually —
          // decoupled from the persistence below (original call order, the
          // deterministic transcript). executeCall never throws, so allSettled
          // isn't needed — but a rejection here would strand a tool_use id with no
          // tool_result and wedge the next model turn, so map defensively PER CALL
          // (N1): an erroring call settles only ITSELF and never holds its
          // siblings' emissions (FR-008).
          outcomes.push(
            ...(await Promise.all(
              batch.map((call, i) =>
                executeCall(call, admissions[i])
                  .catch((e) => ({ result: toolError(call.name, (e as Error).message) }))
                  .then((outcome) => {
                    if (settled.has(call.id)) return outcome;
                    settled.add(call.id);
                    emit(
                      outcome.result === CANCELLED_RESULT
                        ? { type: "tool_cancelled", callId: call.id }
                        : { type: "tool_result", callId: call.id, result: outcome.result },
                    );
                    return outcome;
                  }),
              ),
            )),
          );
          if (signal.aborted) cancelledMidTools = true;
        }

        // Persist in the ORIGINAL call order, never completion order, so the
        // transcript is deterministic and a replay of the same run reads the same
        // way regardless of which tool happened to finish first (FR-002/FR-009).
        // The terminal tool_result/tool_cancelled events were ALREADY emitted at
        // settle above; this loop only persists the tool message, fires the
        // afterToolCall hook, and emits the `message` event (which is what reload
        // orders by). It MUST NOT re-emit a terminal event.
        for (let i = 0; i < batch.length; i++) {
          const call = batch[i];
          const { result, attachments, mcpUi } = outcomes[i];
          await hooks.afterToolCall(call, result);
          const toolMessage: ChatMessage = stamped({
            id: newMessageId(),
            role: "tool",
            content: result,
            toolCallId: call.id,
            ...(attachments?.length ? { attachments } : {}),
            ...(mcpUi ? { mcpUi } : {}),
          });
          messages = [...messages, toolMessage];
          contextMessages = [...contextMessages, forModel(toolMessage)];
          emit({ type: "message", message: toolMessage });
        }
        // One save per batch (a batch of 1 — every sequential tool — is exactly
        // the per-tool save this always did).
        await io.saveMessages(messages);
      }
      if (cancelledMidTools || signal.aborted) return finish({ reason: "cancelled" });
    }

    // ── Step limit: close the turn in-band so the transcript stays settled. ──
    const limitMessage: ChatMessage = stamped({
      id: newMessageId(),
      role: "assistant",
      content: STEP_LIMIT_TEXT(deps.maxSteps),
    });
    messages = [...messages, limitMessage];
    await io.saveMessages(messages);
    emit({ type: "message", message: limitMessage });
    return finish({ reason: "max_steps" });
  } catch (e) {
    // A stopped run ends `cancelled`, whatever threw on the way out — the
    // stop a hook was handed, or a failure that followed it (067 ADR-2, A-3).
    // Before, a failure after a Stop ended the run `error` and called onError.
    if (signal.aborted) return finish({ reason: "cancelled" });
    await hooks.onError(e as Error);
    // A hook that fails the run says which, and why, as fields beside the
    // sentence (067 FR-004, ADR-6).
    return finish({ reason: "error", error: (e as Error).message, ...(e instanceof TurnFailedByHookError ? { failure: e.failure } : {}) });
  }
}
