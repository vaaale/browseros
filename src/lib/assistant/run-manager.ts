// RunManager — the single owner of assistant runs (framework-free; the routes
// wire it to HTTP). Invariants:
//   - at most ONE active run per conversation (double start throws → 409);
//   - the event log is append-only with monotonic seq; viewers replay ?since=
//     then tail live — N tabs are N viewers, never N executors;
//   - cancel is a server-side fact: abort() fires the loop's signal, and after
//     run_finished no further model turn can start, whatever clients do;
//   - frontend tool calls are pending promises here: first submitted result
//     wins, duplicates are ignored, run-abort and timeout settle them in-band.
//
// The instance lives on globalThis (same hot-reload-safe pattern as
// run-command.ts) so Next.js dev recompiles don't orphan active runs.

import type { ChatMessage } from "./messages";
import type { RunEvent, RunEventInput, RunStatus, RunFinishReason, RunFailure } from "./run-events";
import type { AssistantTool, ToolDeclaration } from "./tools";
import { logger } from "@/lib/logging";

/** How long a finished run's event log stays attachable (late viewers, e2e). */
const RETENTION_MS = 5 * 60_000;
/** Safety cap on a single run's event log (text deltas dominate). */
const MAX_EVENTS = 50_000;

export type FrontendOutcome =
  | { kind: "result"; result: string }
  | { kind: "timeout" }
  | { kind: "cancelled" };

interface PendingFrontendCall {
  settle: (outcome: FrontendOutcome) => void;
}

export interface Run {
  id: string;
  conversationId: string;
  agentId: string;
  startedAt: number;
  status: RunStatus;
  error?: string;
  /** Why a hook failed the run, as fields (067 FR-004) — kept beside `error`
   *  for whoever asks after the run. */
  failure?: RunFailure;
  events: RunEvent[];
  seq: number;
  listeners: Set<(e: RunEvent) => void>;
  abort: AbortController;
  pendingFrontend: Map<string, PendingFrontendCall>;
  /** Settles when the loop has fully exited (set by the run starter). Lets an
   *  edit-resubmit cancel the active run and WAIT before truncating. */
  done?: Promise<void>;
  /** The SAME tools object the running loop reads each step (start-run.ts
   *  builds directly into this, never a separate copy) — so addSurfaceTools
   *  can extend an ACTIVE run's tool set mid-run, e.g. when the agent opens an
   *  app window and its Tier 2 surface tools become available, instead of
   *  only taking effect on the conversation's NEXT run. */
  tools: Record<string, AssistantTool>;
  /** 025-agent-delegation-v2: this run's resolved server-tool timeout, set
   *  once at run start. A delegation's inner loop reuses this SAME value for
   *  its own nested runAgentLoop invocation (no separate Settings knob). */
  toolTimeoutMs: number;
  /** 025-agent-delegation-v2: currently-registered surface agents for THIS
   *  run, keyed by derived id — parallels `tools` (snapshotted at run start,
   *  live-pushed mid-run, additive-only). */
  agents: Map<string, SurfaceAgentEntry>;
  /** 049-chat-steering FR-004: user messages injected into this run while it
   *  is in flight, in ARRIVAL order. Mirrors `pendingFrontend`: server-side,
   *  keyed to the RUN rather than to a viewer, which is the whole of what makes
   *  cross-window steering work (FR-014). The agent loop drains it between
   *  steps; nothing else reads it. */
  inbox: ChatMessage[];
  /** Set by `closeInbox` when the loop has drained for the last time. After
   *  this no further injection can be accepted — there is no drain left to
   *  deliver it — so `enqueueInjection` refuses rather than silently swallowing
   *  the message (SC-002: none are dropped). */
  inboxClosed: boolean;
}

/** A window-scoped surface agent as seen by a run (025-agent-delegation-v2).
 *  `toolNames` names entries already present in `run.tools`. */
export interface SurfaceAgentEntry {
  id: string;
  windowId: string;
  name: string;
  description: string;
  systemPrompt: string;
  toolNames: string[];
}

export class RunManager {
  private runs = new Map<string, Run>();
  private byConversation = new Map<string, string>();

  /** Create a run. Throws when the conversation already has an active run.
   *
   *  `claimsConversation: false` makes a run that is NOT "the conversation's
   *  run": it does not take the slot and does not displace whatever holds it.
   *  That is what a DRAFT is (059 FR-022) — it appends nothing and persists
   *  nothing, so it neither races a live reply nor should steal the slot that
   *  the reconnect probe, the active-run refusals and the desktop's list all
   *  read. */
  create(conversationId: string, agentId: string, opts: { claimsConversation?: boolean } = {}): Run {
    const claims = opts.claimsConversation !== false;
    const activeId = this.byConversation.get(conversationId);
    if (claims && activeId && this.runs.get(activeId)?.status === "running") {
      throw new ActiveRunError(activeId);
    }
    const run: Run = {
      id: `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      conversationId,
      agentId,
      startedAt: Date.now(),
      status: "running",
      events: [],
      seq: 0,
      listeners: new Set(),
      abort: new AbortController(),
      pendingFrontend: new Map(),
      tools: {},
      toolTimeoutMs: 0,
      agents: new Map(),
      inbox: [],
      inboxClosed: false,
    };
    this.runs.set(run.id, run);
    if (claims) this.byConversation.set(conversationId, run.id);
    return run;
  }

  get(runId: string): Run | undefined {
    return this.runs.get(runId);
  }

  /** The conversation's active (still running) run, if any. */
  /** Is a run active IN THIS PROCESS?
   *
   *  Named for what it can actually answer (063 FR-006a). The run manager
   *  lives on `globalThis`, so this is per process: a "no" is only ever
   *  optimistic about another process's run. Harmless for a status badge,
   *  unacceptable for a decision to overwrite — those ask
   *  `conversationRunActive` (`@/lib/locks/conversation-lock`).
   *
   *  G-2 happened because one name promised both. */
  activeInThisProcess(conversationId: string): Run | undefined {
    const id = this.byConversation.get(conversationId);
    const run = id ? this.runs.get(id) : undefined;
    return run?.status === "running" ? run : undefined;
  }

  /** Every run still executing, across all conversations — the data behind the
   *  conversation list's live "running" indicator (049 FR-012). Runs are keyed
   *  by conversation here and nowhere else, so this is the one place that can
   *  answer "which conversations are busy right now?". */
  listActive(): Run[] {
    const out: Run[] = [];
    for (const id of this.byConversation.values()) {
      const run = this.runs.get(id);
      if (run?.status === "running") out.push(run);
    }
    return out;
  }

  emit(run: Run, input: RunEventInput): RunEvent {
    const event: RunEvent = { ...input, seq: ++run.seq, ts: Date.now(), runId: run.id };
    run.events.push(event);
    if (run.events.length > MAX_EVENTS) run.events.splice(0, run.events.length - MAX_EVENTS);
    for (const l of run.listeners) {
      try {
        l(event);
      } catch (err) {
        // Contained on purpose — a broken viewer must never stop the run or
        // the other viewers — but reported with its cause (067 A-5): a viewer
        // that threw on every event used to leave no trace at all.
        logger().error("assistant.run", `a viewer of run ${run.id} failed on its ${event.type} event`, err, { runId: run.id, seq: event.seq });
      }
    }
    return event;
  }

  /** Terminal transition. Emits run_finished, settles stragglers, schedules
   *  retention cleanup. Idempotent. */
  finish(run: Run, reason: RunFinishReason, error?: string, failure?: RunFailure): void {
    if (run.status !== "running") return;
    run.status = reason;
    run.error = error;
    if (failure) run.failure = failure;
    for (const [, pending] of run.pendingFrontend) pending.settle({ kind: "cancelled" });
    run.pendingFrontend.clear();
    this.emit(run, { type: "run_finished", reason, error, ...(failure ? { failure } : {}) });
    if (this.byConversation.get(run.conversationId) === run.id) {
      this.byConversation.delete(run.conversationId);
    }
    const timer = setTimeout(() => {
      this.runs.delete(run.id);
      run.listeners.clear();
    }, RETENTION_MS);
    timer.unref?.();
  }

  /** Server-side stop. The loop observes the signal and drives the terminal
   *  run_finished{cancelled}; callers only fire the abort. */
  cancel(runId: string): boolean {
    const run = this.runs.get(runId);
    if (!run || run.status !== "running") return false;
    run.abort.abort();
    return true;
  }

  /** Replay events after `since`, then tail live. Returns unsubscribe. */
  subscribe(run: Run, since: number, onEvent: (e: RunEvent) => void): () => void {
    for (const e of run.events) {
      if (e.seq > since) onEvent(e);
    }
    if (run.status !== "running") return () => undefined;
    run.listeners.add(onEvent);
    return () => run.listeners.delete(onEvent);
  }

  /** Loop-side: dispatch a frontend tool call and await its outcome. Settles on
   *  first submitted result, run abort, or timeout — never hangs, never throws. */
  awaitFrontendResult(run: Run, callId: string, timeoutMs: number): Promise<FrontendOutcome> {
    return new Promise<FrontendOutcome>((resolve) => {
      let done = false;
      const settle = (outcome: FrontendOutcome) => {
        if (done) return;
        done = true;
        run.pendingFrontend.delete(callId);
        clearTimeout(timer);
        run.abort.signal.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      const onAbort = () => settle({ kind: "cancelled" });
      const timer = setTimeout(() => settle({ kind: "timeout" }), timeoutMs);
      timer.unref?.();
      run.abort.signal.addEventListener("abort", onAbort, { once: true });
      if (run.abort.signal.aborted) return onAbort();
      run.pendingFrontend.set(callId, { settle });
    });
  }

  /** 049-chat-steering FR-003/FR-008 — queue a steering message for a run that
   *  is already in flight and announce it to every attached viewer AT ONCE.
   *
   *  The event goes out here, at enqueue, rather than at the drain: the message
   *  is already a fact the moment the server accepts it, and a viewer should
   *  see its own steer land immediately instead of after the current model turn
   *  (SC-001, and it is what makes a second window see it too — FR-014). The
   *  loop persists this SAME object later, so the ids match and the client's
   *  by-id de-dup keeps it from rendering twice (ADR-4).
   *
   *  Returns false when the run can no longer deliver it (already terminal, or
   *  its inbox was closed by the loop's final drain) — the caller must then
   *  fall back to a normal send rather than drop the message. */
  enqueueInjection(run: Run, message: ChatMessage): boolean {
    if (run.status !== "running" || run.inboxClosed) return false;
    const injected: ChatMessage = { ...message, injected: true };
    run.inbox.push(injected);
    this.emit(run, { type: "injected_message", message: injected });
    return true;
  }

  /** Loop-side: take everything queued, in arrival order. Called between steps. */
  drainInbox(run: Run): ChatMessage[] {
    return run.inbox.splice(0, run.inbox.length);
  }

  /** Loop-side, once: take the remainder AND refuse any further injection, in
   *  one step. Closing and draining must be atomic — a message accepted after
   *  the last drain has nothing left to carry it into the transcript. */
  closeInbox(run: Run): ChatMessage[] {
    run.inboxClosed = true;
    return this.drainInbox(run);
  }

  /** Client-side claim: first result wins; duplicates/unknown calls → false. */
  submitToolResult(run: Run, callId: string, result: string): boolean {
    const pending = run.pendingFrontend.get(callId);
    if (!pending) return false;
    pending.settle({ kind: "result", result });
    return true;
  }

  /** Merge newly-available surface tool declarations into a LIVE run (additive
   *  only — mirrors the initial merge in start-run.ts). The agent loop reads
   *  `run.tools` fresh every step, so a tool added here is callable starting
   *  on the run's next step, without waiting for the conversation's next run.
   *  Existing entries are never overwritten. */
  addSurfaceTools(run: Run, declarations: ToolDeclaration[]): void {
    for (const d of declarations) {
      if (d?.name && !run.tools[d.name]) run.tools[d.name] = { ...d, execution: "frontend" };
    }
  }

  /** Merge newly-available surface agents into a LIVE run (025-agent-
   *  delegation-v2), mirroring addSurfaceTools exactly: additive-only, never
   *  overwrites an existing entry, so a window unregistering mid-run does not
   *  retroactively remove its surface agent from an ALREADY-attached run —
   *  the same accepted limitation surface tools already have. */
  addSurfaceAgents(run: Run, agents: SurfaceAgentEntry[]): void {
    for (const a of agents) {
      if (a?.id && !run.agents.has(a.id)) run.agents.set(a.id, a);
    }
  }
}

export class ActiveRunError extends Error {
  constructor(public readonly activeRunId: string) {
    super(`Conversation already has an active run (${activeRunId}).`);
    this.name = "ActiveRunError";
  }
}

const g = globalThis as unknown as { __bosRunManager?: RunManager };

/** The process-wide manager (hot-reload-safe singleton). */
export function runManager(): RunManager {
  if (!g.__bosRunManager) g.__bosRunManager = new RunManager();
  return g.__bosRunManager;
}
