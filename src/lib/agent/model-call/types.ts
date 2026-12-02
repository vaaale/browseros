// The one model-call interface (spec 056). Framework-free: types only.

import type { ChatMessage } from "@/lib/assistant/messages";
import type { ToolDeclaration } from "@/lib/assistant/tools";
import type { TurnToolCall } from "@/lib/assistant/agent-loop";
import type { TokenUsage } from "./usage";
import type { TurnRecorder } from "./record";
import type { Sampling } from "@/lib/agent/sampling";
import type { ReasoningEffort } from "@/lib/agent/reasoning";
import type { TurnPipeline } from "@/lib/assistant/turn/pipeline";

export type ProviderApi = "anthropic-messages" | "chat-completions" | "responses";

export interface ModelCallRequest {
  system?: string;
  /** BOS's own transcript shape; converted per API in one place. */
  messages: ChatMessage[];
  /** Function tools. */
  tools?: ToolDeclaration[];
  /** Force one function tool (UI Preview's render call). */
  toolChoice?: { name: string };
  /** Provider server tools, sent verbatim (native web search / fetch). */
  nativeTools?: Record<string, unknown>[];
  /** A caller that needs one API: an OpenAI-family provider moved to
   *  `responses` for native search. An Anthropic provider never moves. */
  api?: ProviderApi;
  /** The caller's own output budget (title.ts); else the configured one. */
  maxTokens?: number;
  /** A named agent's model override. */
  model?: string;
  /** Anthropic `cache_control` on the system block. */
  cacheSystem?: boolean;
  /** Continue THIS assistant reply from its text (spec 056 FR-015): deltas
   *  carry only the new text, the result is the whole reply. */
  continueFrom?: string;
  signal?: AbortSignal;
  /** A whole-call cap, named `deadline` when it fires (web search). */
  deadlineMs?: number;
  /** Sent as X-Correlation-Id, as before. */
  correlationId?: string;
  /** The assistant message this call is producing, for the turn record
   *  (060 FR-013). Absent for a call with no message of its own. */
  messageId?: string;
  /** What this run asks the model to sample with (060 FR-016). Already merged
   *  — `resolveSampling` settles run-body-over-hook before it gets here — so
   *  the call has one answer, not a precedence rule to re-apply. */
  sampling?: Sampling;
  /** How hard this call asks the model to think (065 FR-006). Already the
   *  conversation's answer — `resolveReasoningEffort` settles override-over-
   *  default — so absence here falls through to the provider's own setting
   *  and `"none"` asks for nothing at all. */
  reasoningEffort?: ReasoningEffort;
  /** Where the turn record goes (060 §3.9). Absent: nothing is recorded, which
   *  is every call made outside a run with observers. */
  recorder?: TurnRecorder;
  /** The turn's step sequencer (060 FR-001). Absent for a call that is not a
   *  conversation turn — a title, a summary, an item's `sdk.llm.complete` —
   *  which has no transcript, no injections and no compaction, so it is not
   *  the nine-step turn this orders. */
  pipeline?: TurnPipeline;
  onDelta?: (d: { kind: "text" | "reasoning"; delta: string }) => void;
  onContinuation?: (c: ContinuationRecord) => void;
}

export interface ContinuationRecord {
  continuation: number;
  of: number;
  budget?: number;
}

/** The provider's own assembled reply, for callers of provider-native tools. */
export type NativeReply =
  | { api: "anthropic-messages"; content: Record<string, unknown>[] }
  | { api: "responses"; output: Record<string, unknown>[] }
  | { api: "chat-completions" };

export interface ModelCallResult {
  /** The whole answer, joined across continuations — never reasoning. */
  text: string;
  reasoning: string;
  /** Complete; arguments are whole JSON strings. */
  toolCalls: TurnToolCall[];
  /** The only successful outcomes. */
  stop: "end" | "tool_calls";
  /** Summed across continuations. */
  usage?: TokenUsage;
  continuations: number;
  native: NativeReply;
}

// ── Internal: one attempt through one API's adapter ─────────────────────────

/** What a continuation sends back: the reply so far, trimmed. Anthropic also
 *  gets the reply's content blocks (server-tool blocks included), so a resumed
 *  turn stays grounded. */
export interface Prefill {
  text: string;
  anthropicBlocks?: Record<string, unknown>[];
}

export interface AttemptBody {
  model: string;
  system?: string;
  messages: ChatMessage[];
  tools: ToolDeclaration[];
  toolChoice?: { name: string };
  nativeTools?: Record<string, unknown>[];
  /** The budget sent; undefined = none (the provider's own default). */
  maxTokens?: number;
  cacheSystem?: boolean;
  prefill?: Prefill;
  correlationId?: string;
  signal?: AbortSignal;
  /** Carried to the converter, which is the one place that knows the body it
   *  built (060 FR-013). */
  messageId?: string;
  /** Applied by the converter through the one shared `applySampling`, so the
   *  accept/drop rule cannot differ between the three (060 FR-016). */
  sampling?: Sampling;
  /** Applied by the converter through the one shared `applyReasoning`, beside
   *  the sampling it also removes on providers that refuse both (065). */
  reasoningEffort?: ReasoningEffort;
  recorder?: TurnRecorder;
  /** The turn's step sequencer, so the converter runs its conversion and its
   *  record in their places (060 FR-001). */
  pipeline?: TurnPipeline;
  /** Which attempt this is: 0, then 1.. per continuation. */
  attempt: number;
  /** When `callModel` started this attempt — shared by the request record and
   *  the response record so a duration is a subtraction, not two clocks. */
  startedAt: number;
}

export interface DeltaSink {
  text(delta: string): void;
  reasoning(delta: string): void;
}

/** Set by the transport for one attempt. */
export interface TransportProbe {
  /** A 2xx response arrived: errors after this are a cut stream. */
  started: boolean;
  /** The server answered a streaming request with a single JSON body. */
  nonStreamed: boolean;
  /** The provider refused the request as too large (HTTP 413). */
  requestTooLarge?: boolean;
  /** Measured serialized request-body byte size (base64 attachments inflated in
   *  place) as it was sent — undefined when the body was not a string and so
   *  could not be measured without consuming it. */
  requestBytes?: number;
}

/** How one attempt's stream ended. `no-signal`: without the API's completion
 *  event. `paused`: Anthropic `pause_turn`. */
export type AttemptEnd = "complete" | "length" | "paused" | "no-signal";

export interface Attempt {
  text: string;
  reasoning: string;
  toolCalls: TurnToolCall[];
  usage?: TokenUsage;
  end: AttemptEnd;
  /** The kind of the last delta received: where a budget stop cut the reply. */
  lastOutput: "text" | "reasoning" | "tool" | "none";
  native: NativeReply;
}
