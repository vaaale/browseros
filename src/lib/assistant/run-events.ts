// Run event vocabulary (framework-free). One run = one server-owned agent loop
// for one conversation. Events are appended to the run's log with a monotonic
// `seq`, streamed to attached viewers as NDJSON, and replayable via ?since=.

import type { ChatMessage } from "./messages";
import type { AlternativesIndex } from "./alternatives";
import type { HookPoint } from "./hooks";

export type RunFinishReason = "completed" | "cancelled" | "error" | "max_steps";

/** A run failed because a hook whose failure fails the run — a provider's or a
 *  preparer's — threw or gave no answer in time (067 FR-004, ADR-6). The facts
 *  `run_finished.error` states in a sentence, as fields: an app shows `cause`
 *  in its own words and knows the failure is its own by `set`'s item prefix
 *  (`<itemId>:<setId>`). */
export interface HookRunFailure {
  kind: "hook";
  /** The set's id — "roleplay:turn", "bos-compactor". */
  set: string;
  hook: HookPoint;
  /** The hook's own message, verbatim; "no answer within <n> ms" for a timeout. */
  cause: string;
  /** The limit the hook ran under, when it gave no answer within it. */
  timedOutAfterMs?: number;
}

/** Why a run failed, structured. A union: a second kind is a member here. */
export type RunFailure = HookRunFailure;

export type RunEventInput =
  // 064: a run that rewound the transcript carries the conversation's
  // alternatives as they are after the cut, so every attached viewer has the
  // new count before the first delta.
  | { type: "run_started"; conversationId: string; agentId: string; truncatedFromMessageId?: string; alternatives?: AlternativesIndex }
  | { type: "step_started"; step: number }
  | { type: "text_delta"; messageId: string; delta: string }
  // 054: a speech cue the model wrote, separated from the text at `at` (an
  // offset into the message's clean content). text_delta never carries one.
  | { type: "cue"; messageId: string; at: number; name: string; value?: string }
  | { type: "reasoning_delta"; messageId: string; delta: string }
  // 056: the reply in `messageId` stopped at the output budget and is being
  // continued — its text keeps arriving as text_delta under the SAME id.
  | { type: "reply_continued"; messageId: string; continuation: number; of: number; budget?: number }
  | { type: "tool_call"; callId: string; name: string; args: string; execution: "server" | "frontend" }
  | { type: "tool_progress"; callId: string; event: unknown }
  | { type: "tool_result"; callId: string; result: string }
  | { type: "tool_cancelled"; callId: string }
  | { type: "message"; message: ChatMessage }
  // 049-chat-steering FR-008: a user message injected into THIS run mid-flight.
  // Emitted at ENQUEUE (not at the drain) so every attached viewer renders it
  // immediately; the agent loop persists the same message object — same id —
  // at the next step boundary, so the drain must NOT re-emit it as `message`
  // (a viewer would render it twice; the store de-dups by id either way).
  | { type: "injected_message"; message: ChatMessage }
  | { type: "state_patch"; patch: Record<string, unknown> }
  // 067 FR-002: a hook set's `prepareTurn` started (no `text`) or reported
  // progress. Ends with the next step_started or run_finished — there is no
  // "prepared" event. Older readers ignore an unknown type.
  | { type: "turn_preparing"; set: string; text?: string }
  // `failure` (067 FR-004): beside `error`, never instead of it — older
  // readers know only the sentence.
  | { type: "run_finished"; reason: RunFinishReason; error?: string; failure?: RunFailure };

export type RunEvent = RunEventInput & { seq: number; ts: number; runId: string };

export type RunStatus = "running" | RunFinishReason;
