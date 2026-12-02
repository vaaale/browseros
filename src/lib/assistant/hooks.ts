// RunHooks — the server-side interception seam for the agent loop
// (framework-free). Features and embedding surfaces hook into a run's decision
// points; the loop stays ignorant of who is listening.
//
// Hooks are fallible guests: every invocation goes through one guard
// (runHook) under its set's time limit, so a broken or slow hook can never
// wedge a run, and every failure, timeout and late failure is reported naming
// the set, the hook and the limit (055 D-1). Every invocation gets its own
// signal, aborted by the run's stop or its own limit (067 ADR-2), so its work
// can stop too. Long work before the reply belongs in `prepareTurn`, under a
// declared budget (067); other long work (e.g. a background job on run
// finish) must spawn it and return.

import type { HookRunFailure, RunFailure, RunFinishReason } from "./run-events";
import type { TurnToolCall } from "./agent-loop";
import type { ChatMessage } from "./messages";
import type { SpeechCue } from "@/lib/cues/cues";
import type { ConversationOwner } from "@/os/chats-dir";
import type { InstructionBlocks } from "@/lib/agent/instructions";
import type { ContextInjection } from "./turn/injections";
import type { Sampling } from "@/lib/agent/sampling";
import type { ModelRequestRecord, ModelResponseRecord } from "@/lib/agent/model-call/record";
import type { SpeechSettlement } from "@/lib/voice/speech-settlement";
import { prepareReporter } from "./turn/prepare";

/** The kinds of run that have an agent loop (057 clarified). A claude-type
 *  delegation spawns a CLI with no loop, so it has no hooks and no kind here. */
export const RUN_KINDS = ["chat", "named-delegation", "ephemeral-delegation", "surface-delegation", "headless"] as const;
export type RunKind = (typeof RUN_KINDS)[number];

/** What every hook is told about the run it is part of. Built by the one
 *  selection function (`selectRunHooks`, run-hooks.ts) and handed to the loop
 *  together with the hooks (`ScopedHooks`), so no starter can pass one without
 *  the other. In a named delegation `agentId` is the DELEGATED agent's (FR-008);
 *  the delegation's tools still act as the parent (ToolContext is unchanged). */
export interface HookContext {
  runId: string;
  conversationId: string;
  agentId: string;
  owner: ConversationOwner;
  runKind: RunKind;
  /** What this run produces (059 FR-025a): absent for an ordinary reply,
   *  "continue" when it extends the last one, "draft" when nothing is
   *  persisted. Rides here beside `owner` and `runKind` rather than becoming a
   *  second context object; 060's provider hooks read it. */
  generation?: "continue" | "draft";
  /** The ids of every hook set selected for this run, in the order they
   *  compose (067 FR-001, C-2) — BOS's and every item's. Frozen. Known before
   *  any hook runs, so a hook can tell which compactor serves the run before
   *  compaction: `bos-compactor` is in every run's sets (it is the default
   *  implementation), so "BOS's standard compactor serves this run" is "none
   *  of my compactor sets is here". */
  sets: readonly string[];
  /** Aborts when the run is stopped (reason: an `AbortError`) or when this
   *  invocation's own time limit passes (a `TimeoutError` naming it) — 067
   *  FR-003. Hand it to whatever the hook awaits (`sdk.embeddings.embed`,
   *  `sdk.llm.complete`, `fetch`). `onRunFinished` and `onSpeechSettled` run
   *  after the run: theirs aborts at their own limit only (POST_RUN_POINTS). */
  signal: AbortSignal;
}

/** What `prepareTurn` is told: the run's context, plus a way to say what it is
 *  preparing (067 FR-002). */
export interface PrepareTurnContext extends HookContext {
  /** Tell the run's viewers what is being prepared ("re-indexing 340 of 912
   *  messages"): a string of at most 200 characters, else a `TypeError`. At
   *  most one event per 250 ms reaches them; the last text always does. */
  progress(text: string): void;
}

/** Where a hook set applies: which conversation owners, which run kinds
 *  (057 FR-006). Declared in code by whoever registers the set; nothing in
 *  Settings edits it. `reason` is an optional sentence a built-in may give
 *  (Settings → Hooks shows it). */
export interface HookScope {
  owners: "any" | ConversationOwner[];
  runKinds: RunKind[];
  reason?: string;
}

/** A set that declares no scope applies exactly where hooks applied before
 *  057: BOS-owned chat runs (FR-007). */
export const DEFAULT_HOOK_SCOPE: HookScope = { owners: ["bos"], runKinds: ["chat"] };

/** An item's declaration, as `registerHooks` takes it: `"self"` names the
 *  declaring item. */
export interface HookScopeDeclaration {
  owners?: "any" | Array<"bos" | "self">;
  runKinds?: RunKind[];
}

function sameOwner(a: ConversationOwner, b: ConversationOwner): boolean {
  if (a === "bos" || b === "bos") return a === b;
  return a.item === b.item;
}

/** THE scope rule: does a set scoped `scope` apply to a run of `kind` in a
 *  conversation owned by `owner`? Pure. */
export function scopeApplies(scope: HookScope, owner: ConversationOwner, kind: RunKind): boolean {
  if (!scope.runKinds.includes(kind)) return false;
  return scope.owners === "any" || scope.owners.some((o) => sameOwner(o, owner));
}

/** A declaration made concrete. Each missing field falls back to the default
 *  on its own; `"self"` becomes `{ item: itemId }`. An unknown run kind or owner
 *  is refused by name — a typo must not silently narrow (or widen) a set. */
export function normalizeScope(decl: HookScopeDeclaration | undefined, itemId?: string): HookScope {
  if (!decl) return DEFAULT_HOOK_SCOPE;
  let runKinds = DEFAULT_HOOK_SCOPE.runKinds;
  if (decl.runKinds !== undefined) {
    if (!Array.isArray(decl.runKinds)) throw new Error(`hook scope: runKinds must be a list of run kinds (${RUN_KINDS.join(", ")})`);
    for (const k of decl.runKinds) {
      if (!(RUN_KINDS as readonly string[]).includes(k)) {
        throw new Error(`hook scope: unknown run kind "${String(k)}" — expected one of ${RUN_KINDS.join(", ")}`);
      }
    }
    runKinds = [...decl.runKinds];
  }
  let owners: HookScope["owners"] = DEFAULT_HOOK_SCOPE.owners;
  if (decl.owners === "any") owners = "any";
  else if (decl.owners !== undefined) {
    if (!Array.isArray(decl.owners)) throw new Error(`hook scope: owners must be "any" or a list of "bos" and "self"`);
    owners = decl.owners.map((o): ConversationOwner => {
      if (o === "bos") return "bos";
      if (o === "self") {
        if (!itemId) throw new Error(`hook scope: owner "self" names the declaring item, and this set has none`);
        return { item: itemId };
      }
      throw new Error(`hook scope: unknown owner "${String(o)}" — expected "bos" or "self"`);
    });
  }
  return { owners, runKinds };
}

/** What a compactor is asked to do (060 FR-021). Everything the one
 *  implementation needed, so an item's compactor is handed the same question
 *  BOS's is — not a smaller one. */
export interface CompactionRequest {
  conversationId: string;
  system: string;
  messages: ChatMessage[];
  maxOutputTokens?: number;
  maxInputTokens?: number;
  /** Room this turn's injections will take, which compaction must not spend
   *  (060 FR-015). */
  reservedTokens: number;
  /** The input budget BOS's own compactor would work to — the window (the
   *  provider's, or the compaction config's assumed one) less the reply's
   *  headroom and `reservedTokens`. Absent only when BOS could not read its
   *  compaction config (logged with its cause), the case in which its own
   *  compactor also leaves the transcript as it stands. */
  budgetTokens?: number;
  /** Provider tokens per ESTIMATED token for this request — the provider's
   *  count of the whole request divided by the estimator's figure for it
   *  (022 Amendment A, FR-027); 1 when the provider does not count. Every
   *  figure a compactor derives from the estimator, multiplied by this, is in
   *  the provider's tokens: `maxOutputTokens`, `maxInputTokens`,
   *  `reservedTokens` and `budgetTokens` already are. What the compactor
   *  returns is counted again before it is sent. */
  tokenRatio: number;
  /** This run persists nothing (059 FR-022). A compactor must write no
   *  sidecar — the transcript writer was made inert for a draft, and a
   *  summary of it is the same leak by another file (FR-023a). */
  draft: boolean;
}

/** What a `runOptions` provider supplies for its scope. One object rather than
 *  a hook per setting, so a later run-level setting is a field here and not a
 *  tenth hook point. */
export interface RunOptions {
  sampling?: Sampling;
  /** A cap on each reply's output tokens for this run — below the provider's
   *  configured budget, never above it (an item's "maximum reply length"). */
  maxOutputTokens?: number;
}

export interface ToolCallDecision {
  allow: boolean;
  reason?: string;
}

export interface RunHooks {
  /** Long work the reply needs done first (067 FR-002, C-1): re-indexing, a
   *  warm-up. Once per RUN — not per model turn — after the user's message is
   *  saved (it is in `view`) and before anything composes the prompt, so every
   *  other hook may use what it prepared. Class `preparer`: every set's runs,
   *  in set order, under the budget its set declared (`budgets.prepareTurn`,
   *  ≤ PREPARE_TURN_CEILING_MS; 15 s without one). Its failure fails the run,
   *  naming the set; Stop aborts `ctx.signal`. */
  prepareTurn?: (view: readonly ChatMessage[], ctx: PrepareTurnContext) => Promise<void>;
  /** PROVIDE the whole system prompt for this scope, from BOS's own blocks
   *  (060 FR-003). At most one set may; its failure fails the turn.
   *
   *  Return a string to replace BOS's composition, or `undefined` for "not
   *  mine" — which is NOT the same as `""`, a deliberately empty prompt.
   *  `extendSystemPrompt` contributions are still appended afterwards, so this
   *  replaces what composeInstructions produced, not what the model finally
   *  receives (FR-003a). */
  composeSystemPrompt?: (ctx: HookContext, blocks: InstructionBlocks) => Promise<string | undefined>;
  /** Settings for the WHOLE run that there is exactly one of — today, the
   *  sampling defaults for this scope (060 FR-016a).
   *
   *  A provider, for the same reason the system prompt is: two sets each
   *  naming a temperature has no answer, and a swallowed failure would send
   *  BOS's default in a character's place. The RUN BODY still wins per
   *  parameter, so this supplies the values the run did not name. */
  runOptions?: (ctx: HookContext) => Promise<RunOptions | undefined>;
  /** THE compactor for this scope (060 FR-021). A provider: there is one
   *  answer to "what does the model see when the transcript is too long".
   *
   *  BOS registers its own as the DEFAULT implementation of this same
   *  contract rather than as an `if` beside it — which is what makes the
   *  uninstall fallback correct instead of a patch: when an item's compactor
   *  is gone or fails, falling back is simply selecting the default again
   *  (FR-022a).
   *
   *  Returns the messages to send, or `undefined` to decline. */
  compact?: (request: CompactionRequest, ctx: HookContext) => Promise<ChatMessage[] | undefined>;
  /** Contribute context for THIS model turn, at a chosen depth (060 FR-010).
   *
   *  Called once per turn of a multi-step run, with a READ-ONLY view of the
   *  messages as they stand. What it returns reaches the model and is never
   *  persisted: the stored transcript is byte-identical to one with no
   *  injections (FR-011). */
  injectContext?: (view: readonly ChatMessage[], ctx: HookContext) => Promise<ContextInjection[] | undefined>;
  /** Extra system-prompt text appended after the agent's composed instructions. */
  extendSystemPrompt?: (ctx: HookContext) => Promise<string | undefined>;
  /** Veto/inspect a tool call BEFORE it executes. A deny becomes an in-band
   *  `Error: <tool>: blocked …` tool result — the agent always learns why. */
  beforeToolCall?: (call: TurnToolCall, ctx: HookContext) => Promise<ToolCallDecision | void>;
  /** Observe the request as SENT — after provider conversion, before
   *  transport (060 FR-013). Contained like every observer. */
  onModelRequest?: (record: ModelRequestRecord, ctx: HookContext) => Promise<void>;
  /** Observe how the model answered, or how it failed (060 FR-014). */
  onModelResponse?: (record: ModelResponseRecord, ctx: HookContext) => Promise<void>;
  /** Observe a tool call's settled result (including in-band errors). */
  afterToolCall?: (call: TurnToolCall, result: string, ctx: HookContext) => Promise<void>;
  /** Run after the loop ends. Can inspect/modify the response. Return the
   *  (possibly modified) response, or undefined to pass through. */
  afterRun?: (response: { text: string; cues?: SpeechCue[]; toolCalls: TurnToolCall[] }, ctx: HookContext) => Promise<{ text: string; toolCalls: TurnToolCall[] } | undefined>;
  /** Observe run completion (any reason, including cancelled). */
  onRunFinished?: (summary: RunFinishSummary, ctx: HookContext) => Promise<void>;
  /** Handle errors that occur during the run. */
  onError?: (error: Error, ctx: HookContext) => Promise<void>;
  /** One assistant message of this run has finished being spoken — or never
   *  will be (061 FR-007, FR-010). Exactly once per message of a chat run, and
   *  possibly after the run itself has ended: `ctx` is the spoken run's. */
  onSpeechSettled?: (settlement: SpeechSettlement, ctx: HookContext) => Promise<void>;
}

/** What `onRunFinished` is told: how the run ended — and, when a hook failed
 *  it, which one and why (067 FR-004), so an item's own observer can tell. */
export interface RunFinishSummary {
  reason: RunFinishReason;
  error?: string;
  failure?: RunFailure;
}

/** The limit for BOS's own run hooks (the feature-branch hook, global run-hook
 *  sets such as voice mode, per-run hooks). Plugins carry their own
 *  (PLUGIN_HOOK_TIMEOUT_MS, src/lib/plugins/registry.ts). Hooks are decision
 *  points, not workers. */
export const RUN_HOOK_TIMEOUT_MS = 10_000;

/** The longest budget a set may declare for `prepareTurn` (067 ADR-4): ten
 *  minutes, the longest one thing in a run already waits (the tool idle
 *  timeout's default). A ceiling is what keeps "preparing" distinguishable
 *  from "stuck". */
export const PREPARE_TURN_CEILING_MS = 600_000;

/** The hook points that run AFTER the run (067 ADR-2): their signal is not
 *  linked to the run's stop — linked, every `onRunFinished` of a cancelled run
 *  would start aborted. They abort at their own limit only. */
export const POST_RUN_POINTS: readonly HookPoint[] = ["onRunFinished", "onSpeechSettled"];

/** A hook set as the run composes it: who registered it, its hooks, and the
 *  time limit each of its hook invocations runs under. */
export interface HookSet {
  id: string;
  hooks: RunHooks;
  limitMs: number;
  /** Cue names this set does not want replayed into the model's view
   *  (060 FR-020). DECLARATIVE, not a hook: there is nothing to decide per
   *  turn, and a hook would invite one that decides differently each time —
   *  which is a transcript that reads differently on every replay.
   *
   *  A role-play engine uses it for its own bookkeeping cues: the model wrote
   *  them, the voice acts on them, and feeding them back teaches it to write
   *  more of them. */
  cueReplay?: { suppress: string[] };
  /** Longer limits for the points that take one — `prepareTurn` only, ms, at
   *  most PREPARE_TURN_CEILING_MS (067 ADR-4). Validated where an item
   *  declares it (`registerHooks`); every other point keeps `limitMs`. */
  budgets?: { prepareTurn?: number };
  /** Provider hooks this set supplies as BOS's DEFAULT implementation.
   *
   *  A default does not conflict with another set's provider — it is what runs
   *  when nobody else provides, and what the composition falls back to when
   *  whoever did provide fails (060 FR-022a). Only BOS's own built-ins declare
   *  this; an item cannot, because "the default" is not something a scope's
   *  guest gets to be. */
  defaults?: HookPoint[];
  /** Where the set applies. Absent: DEFAULT_HOOK_SCOPE (FR-007). */
  scope?: HookScope;
}

/** The hooks one run gets, composed, with the context they run under and the
 *  sets that were kept (`selectRunHooks`). */
/** Where a run's preparation is reported: the set preparing, and its latest
 *  progress text (absent when it starts). The loop makes these run events
 *  (`turn_preparing`); the composer never learns of events. */
export type PreparingSink = (e: { set: string; text?: string }) => void;

/** The run's hooks as THE composer returns them: a set's hooks, except that
 *  the composed `prepareTurn` is handed where to report progress (067 ADR-3)
 *  and builds each set's `progress` itself. */
export type ComposedRunHooks = Omit<RunHooks, "prepareTurn"> & {
  prepareTurn: (view: readonly ChatMessage[], ctx: HookContext, onPreparing: PreparingSink) => Promise<void>;
};

export interface ScopedHooks {
  hooks: ComposedRunHooks;
  context: HookContext;
  sets: HookSet[];
}

/** Each hook point of a run with its context already bound — how the agent
 *  loop calls its hooks, so it never builds (or mis-builds) a context of its
 *  own. A run with no hooks gets no-ops. */
export interface BoundHooks {
  prepareTurn(view: readonly ChatMessage[], onPreparing: PreparingSink): Promise<void>;
  composeSystemPrompt(blocks: InstructionBlocks): Promise<string | undefined>;
  runOptions(): Promise<RunOptions | undefined>;
  compact(request: CompactionRequest): Promise<ChatMessage[] | undefined>;
  injectContext(view: readonly ChatMessage[]): Promise<ContextInjection[]>;
  extendSystemPrompt(): Promise<string | undefined>;
  beforeToolCall(call: TurnToolCall): Promise<ToolCallDecision | void>;
  onModelRequest(record: ModelRequestRecord): Promise<void>;
  onModelResponse(record: ModelResponseRecord): Promise<void>;
  afterToolCall(call: TurnToolCall, result: string): Promise<void>;
  afterRun(response: { text: string; cues?: SpeechCue[]; toolCalls: TurnToolCall[] }): Promise<{ text: string; toolCalls: TurnToolCall[] } | undefined>;
  onRunFinished(summary: RunFinishSummary): Promise<void>;
  onError(error: Error): Promise<void>;
  onSpeechSettled(settlement: SpeechSettlement): Promise<void>;
}

/** Every cue name the run's sets suppress, as one set. The union, because
 *  suppression is subtractive: a cue one set wants hidden is not made visible
 *  again by another set's silence. */
export function suppressedCueNames(sets: HookSet[] | undefined): ReadonlySet<string> {
  const names = new Set<string>();
  for (const s of sets ?? []) for (const name of s.cueReplay?.suppress ?? []) names.add(name);
  return names;
}

export function bindHooks(scoped: ScopedHooks | undefined): BoundHooks {
  const h: Partial<ComposedRunHooks> = scoped?.hooks ?? {};
  const ctx = scoped?.context;
  return {
    prepareTurn: async (view, onPreparing) => {
      if (ctx && h.prepareTurn) await h.prepareTurn(view, ctx, onPreparing);
    },
    composeSystemPrompt: async (blocks) => (ctx && h.composeSystemPrompt ? h.composeSystemPrompt(ctx, blocks) : undefined),
    runOptions: async () => (ctx && h.runOptions ? h.runOptions(ctx) : undefined),
    compact: async (request) => (ctx && h.compact ? h.compact(request, ctx) : undefined),
    injectContext: async (view) => (ctx && h.injectContext ? ((await h.injectContext(view, ctx)) ?? []) : []),
    extendSystemPrompt: async () => (ctx && h.extendSystemPrompt ? h.extendSystemPrompt(ctx) : undefined),
    beforeToolCall: async (call) => (ctx && h.beforeToolCall ? h.beforeToolCall(call, ctx) : undefined),
    onModelRequest: async (record) => {
      if (ctx && h.onModelRequest) await h.onModelRequest(record, ctx);
    },
    onModelResponse: async (record) => {
      if (ctx && h.onModelResponse) await h.onModelResponse(record, ctx);
    },
    afterToolCall: async (call, result) => {
      if (ctx && h.afterToolCall) await h.afterToolCall(call, result, ctx);
    },
    afterRun: async (response) => (ctx && h.afterRun ? h.afterRun(response, ctx) : undefined),
    onRunFinished: async (summary) => {
      if (ctx && h.onRunFinished) await h.onRunFinished(summary, ctx);
    },
    onError: async (error) => {
      if (ctx && h.onError) await h.onError(error, ctx);
    },
    onSpeechSettled: async (settlement) => {
      if (ctx && h.onSpeechSettled) await h.onSpeechSettled(settlement, ctx);
    },
  };
}

export type HookPoint = keyof RunHooks;

/** Every hook point, in the order a run reaches them — the one list
 *  `registerHooks` checks an item's declaration against (an unknown point is
 *  refused by name), so a new point is added here and nowhere else. */
export const HOOK_POINTS = [
  "prepareTurn",
  "composeSystemPrompt",
  "runOptions",
  "compact",
  "injectContext",
  "extendSystemPrompt",
  "beforeToolCall",
  "onModelRequest",
  "onModelResponse",
  "afterToolCall",
  "afterRun",
  "onRunFinished",
  "onError",
  "onSpeechSettled",
] as const satisfies readonly HookPoint[];

/** What KIND of thing a hook is, which is what decides what its FAILURE does
 *  (060 §3.2). A property of the hook, not of who registered it.
 *
 *  - **provider** — supplies something there is exactly one of. Two sets
 *    providing it for one scope is an error; a failure FAILS THE TURN, naming
 *    the set. Containing it would mean the model silently received BOS's
 *    default instead of the character's — a plausible wrong value, which
 *    AGENTS.md §1.2 calls the worst case.
 *  - **contributor** — results combine. A failure is contained and reported:
 *    one broken contributor must not silence the rest, and a missed injection
 *    is a smaller harm than a dead turn.
 *  - **observer** — watches. A failure is contained and reported; an observer
 *    that could fail a turn would not be an observer.
 *
 *  `satisfies Record<HookPoint, HookClass>` is the point: a new hook point
 *  does not compile until it has been classed. */
export type HookClass = "preparer" | "provider" | "contributor" | "observer";

export const HOOK_CLASSES = {
  prepareTurn: "preparer",
  composeSystemPrompt: "provider",
  runOptions: "provider",
  compact: "provider",
  injectContext: "contributor",
  extendSystemPrompt: "contributor",
  beforeToolCall: "contributor",
  onModelRequest: "observer",
  onModelResponse: "observer",
  afterToolCall: "observer",
  afterRun: "contributor",
  onRunFinished: "observer",
  onError: "observer",
  onSpeechSettled: "observer",
} as const satisfies Record<HookPoint, HookClass>;

/** A hook whose failure fails the run — a provider's or a preparer's —
 *  failed or timed out. Carries the set so the run's error says whose, and
 *  `failure`, the same facts as fields (067 FR-004), so an app can show the
 *  cause in its own words without parsing this message. */
export class TurnFailedByHookError extends Error {
  /** `timedOutAfterMs`: it gave no answer within that limit (and `cause` is
   *  then none). */
  constructor(
    readonly setId: string,
    readonly hook: HookPoint,
    cause: unknown,
    readonly timedOutAfterMs?: number,
  ) {
    super(
      timedOutAfterMs !== undefined
        ? `hook ${hook} of ${setId} timed out after ${timedOutAfterMs} ms`
        : `hook ${hook} of ${setId} failed: ${causeMessage(cause)}`,
      timedOutAfterMs !== undefined ? undefined : { cause },
    );
    this.name = "TurnFailedByHookError";
  }

  get failure(): HookRunFailure {
    const base = { kind: "hook" as const, set: this.setId, hook: this.hook };
    return this.timedOutAfterMs !== undefined
      ? { ...base, cause: `no answer within ${this.timedOutAfterMs} ms`, timedOutAfterMs: this.timedOutAfterMs }
      : { ...base, cause: causeMessage(this.cause) };
  }
}

/** The time limit one invocation of `point` of `set` runs under (067
 *  ADR-4): the set's declared budget for that point, else its `limitMs`. */
export function limitFor(set: HookSet, point: HookPoint): number {
  return (point === "prepareTurn" ? set.budgets?.prepareTurn : undefined) ?? set.limitMs;
}

/** Why a hook contributed nothing. */
export type HookFailure =
  | { kind: "failed"; set: string; hook: HookPoint; limitMs: number; cause: unknown }
  | { kind: "timed-out"; set: string; hook: HookPoint; limitMs: number }
  | { kind: "failed-after-timeout"; set: string; hook: HookPoint; limitMs: number; cause: unknown }
  /** The run was stopped and the hook settled anyway — with a value, or with
   *  an error that is not the stop (067 ADR-2). Its leftover work is its own
   *  bug, now visible. */
  | { kind: "ignored-stop"; set: string; hook: HookPoint; limitMs: number; cause?: unknown };

/** Receives every hook failure: a readable message plus the structured failure
 *  (wire it to the logger; `cause` carries the error). */
export type HookErrorSink = (message: string, failure: HookFailure) => void;

/** `aborted`: the run was stopped — not a failure, nothing was reported. */
export type HookOutcome<T> = { ok: true; value: T } | { ok: false; failure: HookFailure } | { ok: false; aborted: true };

function causeMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** What a hook that honoured its signal rejects with: the stop. */
function isAbort(cause: unknown): boolean {
  return (cause as { name?: unknown } | null)?.name === "AbortError";
}

/** The reason a stopped run gives every hook it stops (067 ADR-2). */
export function runStoppedReason(): DOMException {
  return new DOMException("the run was stopped", "AbortError");
}

/** THE guard: run one hook of `set` under its limit (`limitFor`). Never
 *  throws; every failure goes to `report` and comes back as `{ok:false}`.
 *
 *  `fn` is handed the invocation's OWN signal (067 ADR-2), which aborts when
 *  `run` — the run's stop — aborts (reason: an `AbortError`), or when the
 *  limit passes (reason: a `TimeoutError` naming it). The points that run
 *  after the run (POST_RUN_POINTS) are not linked to `run`: their signal
 *  aborts at their limit only.
 *  - the hook rejects (or throws) first → `failed`, with the cause;
 *  - the limit passes first → `timed-out`; its promise stays observed: a later
 *    rejection is reported as `failed-after-timeout` (unless it is the signal's
 *    own reason — the hook honoured it) and a later resolution is ignored;
 *  - the run is stopped first → `{ok:false, aborted:true}` AT ONCE, nothing
 *    reported: a stop waits for no hook. If the hook then settles with
 *    anything but an `AbortError`, it ignored its signal: `ignored-stop`.
 *  A run already stopped calls no in-run hook at all. */
export function runHook<T>(
  set: HookSet,
  hook: HookPoint,
  fn: (signal: AbortSignal) => Promise<T>,
  report?: HookErrorSink,
  run?: AbortSignal,
): Promise<HookOutcome<T>> {
  const linked = run && !POST_RUN_POINTS.includes(hook) ? run : undefined;
  if (linked?.aborted) return Promise.resolve({ ok: false, aborted: true });
  const limitMs = limitFor(set, hook);
  const where = `hook ${hook} of ${set.id}`;
  const controller = new AbortController();
  let pending: Promise<T>;
  try {
    pending = Promise.resolve(fn(controller.signal));
  } catch (e) {
    pending = Promise.reject(e);
  }
  return new Promise<HookOutcome<T>>((resolve) => {
    let over: "timed-out" | "stopped" | undefined;
    const onStop = () => {
      if (over) return;
      over = "stopped";
      clearTimeout(timer);
      controller.abort(runStoppedReason());
      resolve({ ok: false, aborted: true });
    };
    const timer = setTimeout(() => {
      if (over) return;
      over = "timed-out";
      linked?.removeEventListener("abort", onStop);
      controller.abort(new DOMException(`${where} timed out after ${limitMs} ms`, "TimeoutError"));
      const failure: HookFailure = { kind: "timed-out", set: set.id, hook, limitMs };
      report?.(`${where} timed out after ${limitMs} ms`, failure);
      resolve({ ok: false, failure });
    }, limitMs);
    timer.unref?.();
    linked?.addEventListener("abort", onStop, { once: true });
    const ignoredStop = (cause?: unknown) =>
      report?.(`${where} settled after the run was stopped — it does not honour ctx.signal`, {
        kind: "ignored-stop",
        set: set.id,
        hook,
        limitMs,
        ...(cause === undefined ? {} : { cause }),
      });
    pending.then(
      (value) => {
        if (over === "stopped") return ignoredStop();
        if (over) return; // too late: the run has moved on without it
        clearTimeout(timer);
        linked?.removeEventListener("abort", onStop);
        resolve({ ok: true, value });
      },
      (cause) => {
        if (over === "stopped") {
          if (!isAbort(cause)) ignoredStop(cause);
          return;
        }
        if (over === "timed-out") {
          if (cause === controller.signal.reason) return; // it honoured its signal
          report?.(`${where} failed after its ${limitMs} ms timeout: ${causeMessage(cause)}`, {
            kind: "failed-after-timeout",
            set: set.id,
            hook,
            limitMs,
            cause,
          });
          return;
        }
        clearTimeout(timer);
        linked?.removeEventListener("abort", onStop);
        const failure: HookFailure = { kind: "failed", set: set.id, hook, limitMs, cause };
        report?.(`${where} failed: ${causeMessage(cause)}`, failure);
        resolve({ ok: false, failure });
      },
    );
  });
}

/** One hook of `set` under the guard, handed `ctx` with the invocation's own
 *  signal in place of the run's (067 ADR-2). */
function guarded<T, C extends HookContext>(set: HookSet, hook: HookPoint, ctx: C, fn: (ctx: C) => Promise<T>, report?: HookErrorSink) {
  return runHook(set, hook, (signal) => fn({ ...ctx, signal }), report, ctx.signal);
}

/** The value a PROVIDER supplied — or a throw, naming the set (060 §3.2).
 *
 *  The deliberate opposite of `contribution()` below. A provider supplies
 *  something there is exactly one of, so swallowing its failure does not
 *  degrade the turn, it CHANGES it: the model receives BOS's default where the
 *  caller arranged for something else, and nothing says so. Still goes through
 *  `runHook`, so a provider is bounded by its set's time limit and a timeout
 *  fails the turn too. A stopped run throws the stop: the run is cancelled,
 *  not failed. */
async function provided<T, C extends HookContext>(set: HookSet, hook: HookPoint, ctx: C, fn: (ctx: C) => Promise<T>, report?: HookErrorSink): Promise<T> {
  return settled(set, hook, await guarded(set, hook, ctx, fn, report));
}

/** A provider's or preparer's outcome as its value, or the throw that fails
 *  (or, on a stop, cancels) the run. */
function settled<T>(set: HookSet, hook: HookPoint, outcome: HookOutcome<T>): T {
  if (outcome.ok) return outcome.value;
  if ("aborted" in outcome) throw runStoppedReason();
  const f = outcome.failure;
  if (f.kind === "timed-out") throw new TurnFailedByHookError(set.id, hook, undefined, f.limitMs);
  throw new TurnFailedByHookError(set.id, hook, "cause" in f ? f.cause : f.kind);
}

/** The value a hook contributed, or undefined when it failed, timed out or
 *  the run was stopped — the OBSERVER policy: a broken hook never wedges or
 *  fails the run. */
async function contribution<T, C extends HookContext>(set: HookSet, hook: HookPoint, ctx: C, fn: (ctx: C) => Promise<T>, report?: HookErrorSink): Promise<T | undefined> {
  const outcome = await guarded(set, hook, ctx, fn, report);
  return outcome.ok ? outcome.value : undefined;
}

/** THE composer. Every contributor to a run — the feature-branch hook, each
 *  global run-hook set, each active plugin, per-run hooks — is one named set,
 *  in the order given:
 *  - injectContext: results concatenate (each set's injections, in order);
 *  - afterRun: pipeline (each hook transforms the value);
 *  - extendSystemPrompt: results concatenate (blank-line separated);
 *  - beforeToolCall: the FIRST deny wins;
 *  - afterToolCall / onRunFinished / onError: every hook runs.
 *  Every hook is handed `{ ...ctx, signal }` — its invocation's own signal.
 *  `report` receives every failure (wire it to the logger). */
export function composeHooks(sets: HookSet[], report?: HookErrorSink): ComposedRunHooks {
  const all = sets.filter((s) => s && s.hooks);

  /** THE provider composition, for every provider hook.
   *
   *  At most one set may provide a hook for a scope — `selectRunHooks` refuses
   *  a run with two (FR-005) — so `find` expresses "one" here rather than
   *  breaking a tie. BOS's DEFAULT implementations are not counted as
   *  providers and sit behind whoever did provide.
   *
   *  A provider's failure fails the turn, because the alternative is the model
   *  silently receiving BOS's answer in the provider's place. The one
   *  exception is a hook that HAS a default: there, falling back IS selecting
   *  the default again (FR-022a), which is a different thing from swallowing —
   *  the failure is still reported, and the answer still comes from a
   *  registered implementation of the same contract rather than from an `if`.
   *  An owner's `undefined` is a decline, and selects the default too. A stop
   *  is no failure: it is not fallen back from. */
  async function provideOne<T>(hook: HookPoint, ctx: HookContext, call: (set: HookSet, ctx: HookContext) => Promise<T>): Promise<T | undefined> {
    const owner = all.find((s) => s.hooks[hook] && !s.defaults?.includes(hook));
    const fallback = all.find((s) => s.hooks[hook] && s.defaults?.includes(hook));
    if (!owner) return fallback ? provided(fallback, hook, ctx, (c) => call(fallback, c), report) : undefined;
    if (!fallback) return provided(owner, hook, ctx, (c) => call(owner, c), report);
    const outcome = await guarded(owner, hook, ctx, (c) => call(owner, c), report);
    // An owner that DECLINES (`undefined`, "not mine") is served by the
    // default, as its contract says (067 A-1) — before, its decline was
    // returned as THE answer and the transcript went to the model uncompacted.
    if (outcome.ok && outcome.value !== undefined) return outcome.value;
    if (!outcome.ok && "aborted" in outcome) return settled(owner, hook, outcome);
    return provided(fallback, hook, ctx, (c) => call(fallback, c), report);
  }

  return {
    // THE preparer composition (067 ADR-3): every set's, in set order, one at
    // a time (two at once would race the one-model server), each under its
    // own budget (`limitFor`). A failure or timeout fails the run naming the
    // set, and no later set prepares — composing the prompt from a stale index
    // is the plausible wrong value AGENTS.md §1.2 names. Progress goes to the
    // run through `onPreparing`; the composer never learns of run events.
    prepareTurn: async (view, ctx, onPreparing) => {
      for (const s of all) {
        const h = s.hooks.prepareTurn;
        if (!h) continue;
        const reporter = prepareReporter(s.id, onPreparing, { signal: ctx.signal });
        try {
          const outcome = await guarded(s, "prepareTurn", { ...ctx, progress: (text: string) => reporter.progress(text) }, (c) => h(view, c), report);
          settled(s, "prepareTurn", outcome);
        } finally {
          reporter.settle();
        }
      }
    },
    composeSystemPrompt: async (ctx, blocks) => provideOne("composeSystemPrompt", ctx, (s, c) => s.hooks.composeSystemPrompt!(c, blocks)),
    runOptions: async (ctx) => provideOne("runOptions", ctx, (s, c) => s.hooks.runOptions!(c)),
    compact: async (request, ctx) => provideOne("compact", ctx, (s, c) => s.hooks.compact!(request, c)),
    injectContext: async (view, ctx) => {
      // Contributions concatenate in set order, so several sets injecting is
      // the normal case and each one's placement is its own.
      const all_: ContextInjection[] = [];
      for (const s of all) {
        const h = s.hooks.injectContext;
        if (!h) continue;
        const some = await contribution(s, "injectContext", ctx, (c) => h(view, c), report);
        if (some?.length) all_.push(...some);
      }
      return all_;
    },
    extendSystemPrompt: async (ctx) => {
      const parts: string[] = [];
      for (const s of all) {
        const h = s.hooks.extendSystemPrompt;
        if (!h) continue;
        const extra = await contribution(s, "extendSystemPrompt", ctx, (c) => h(c), report);
        if (extra?.trim()) parts.push(extra.trim());
      }
      return parts.length ? parts.join("\n\n") : undefined;
    },
    beforeToolCall: async (call, ctx) => {
      for (const s of all) {
        const h = s.hooks.beforeToolCall;
        if (!h) continue;
        const decision = await contribution(s, "beforeToolCall", ctx, (c) => h(call, c), report);
        if (decision && decision.allow === false) return decision;
      }
      return { allow: true };
    },
    onModelRequest: async (record, ctx) => {
      for (const s of all) {
        const h = s.hooks.onModelRequest;
        if (!h) continue;
        await contribution(s, "onModelRequest", ctx, (c) => h(record, c), report);
      }
    },
    onModelResponse: async (record, ctx) => {
      for (const s of all) {
        const h = s.hooks.onModelResponse;
        if (!h) continue;
        await contribution(s, "onModelResponse", ctx, (c) => h(record, c), report);
      }
    },
    afterToolCall: async (call, result, ctx) => {
      for (const s of all) {
        const h = s.hooks.afterToolCall;
        if (!h) continue;
        await contribution(s, "afterToolCall", ctx, (c) => h(call, result, c), report);
      }
    },
    afterRun: async (response, ctx) => {
      let current = response;
      for (const s of all) {
        const h = s.hooks.afterRun;
        if (!h) continue;
        const result = await contribution(s, "afterRun", ctx, (c) => h(current, c), report);
        if (result) current = result;
      }
      return current;
    },
    onRunFinished: async (summary, ctx) => {
      for (const s of all) {
        const h = s.hooks.onRunFinished;
        if (!h) continue;
        await contribution(s, "onRunFinished", ctx, (c) => h(summary, c), report);
      }
    },
    onError: async (error, ctx) => {
      for (const s of all) {
        const h = s.hooks.onError;
        if (!h) continue;
        await contribution(s, "onError", ctx, (c) => h(error, c), report);
      }
    },
    onSpeechSettled: async (settlement, ctx) => {
      for (const s of all) {
        const h = s.hooks.onSpeechSettled;
        if (!h) continue;
        await contribution(s, "onSpeechSettled", ctx, (c) => h(settlement, c), report);
      }
    },
  };
}

// ── Global registry ──────────────────────────────────────────────────────────
// BOS features (memory loops, telemetry, session state) register hooks that
// apply to EVERY run; per-run hooks are passed by in-process starters. Lives on
// globalThis so dev hot-reload keeps registrations coherent (re-registering
// under the same id replaces).

const g = globalThis as unknown as { __bosRunHooks?: Map<string, RunHooks> };

function registry(): Map<string, RunHooks> {
  if (!g.__bosRunHooks) g.__bosRunHooks = new Map();
  return g.__bosRunHooks;
}

export function registerRunHooks(id: string, hooks: RunHooks): void {
  registry().set(id, hooks);
}

export function unregisterRunHooks(id: string): void {
  registry().delete(id);
}

/** The global run-hook sets, each named by the id it was registered under. */
export function globalRunHooks(): HookSet[] {
  return [...registry().entries()].map(([id, hooks]) => ({ id, hooks, limitMs: RUN_HOOK_TIMEOUT_MS }));
}
