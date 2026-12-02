// The turn record — what was actually SENT to the model, and what came back
// (060 FR-013, FR-014, FR-014a; design §3.9).
//
// Taken after the converter produced the body and before the transport sends
// it, which is the only point where "what was sent" and "what was intended"
// are the same thing. A record built from `ModelCallRequest` would be the
// latter: it is BOS's shape, before tool declarations are translated, before
// a continuation prefill is appended, and before any sampling parameter the
// provider does not accept has been dropped.
//
// NO CREDENTIALS, by construction: the record carries the converter's BODY,
// and the api key and the authorization header live in the transport
// (transport.ts), never in a body. That is a property worth asserting rather
// than trusting — tests/agent/turn-record.test.ts checks it over all three
// converters, because the cost of a converter one day putting auth in a body
// is every observer seeing a key.

import type { TurnToolCall } from "@/lib/assistant/agent-loop";
import type { TokenUsage } from "./usage";
import type { ProviderApi } from "./types";

/** The request, as sent. */
export interface ModelRequestRecord {
  /** The assistant message this turn is producing, so an observer can tie the
   *  record to the reply the user sees. Absent for a call with no message of
   *  its own (a title, a summary). */
  messageId?: string;
  /** The configured provider id (`anthropic`, `openai-compatible`, …). */
  provider: string;
  /** Which provider API the body is shaped for — the body's shape follows it. */
  api: ProviderApi;
  model: string;
  /** The body the converter produced, exactly as handed to the SDK. */
  body: Record<string, unknown>;
  /** Sampling parameters this provider does not accept, dropped by name
   *  (FR-019). Empty when nothing was dropped — never absent, so an observer
   *  need not tell "none" from "not reported". */
  dropped: string[];
  /** Which attempt this is: 0, then 1.. for each continuation (spec 056). A
   *  continued reply really is several requests, and a record that hid that
   *  would under-count what a turn cost. */
  attempt: number;
  startedAt: number;
}

/** The response, as received — or the failure. */
export interface ModelResponseRecord {
  messageId?: string;
  attempt: number;
  /** Raw text with cues still inline (054): what the model wrote, not what the
   *  transcript keeps. */
  text?: string;
  toolCalls?: TurnToolCall[];
  usage?: TokenUsage;
  startedAt: number;
  /** When the first output — text or reasoning — arrived; absent when none
   *  did (a reply of tool calls only, a failure before any). With startedAt,
   *  the time to first token. */
  firstTokenAt?: number;
  endedAt: number;
  durationMs: number;
  /** Set instead of the rest when the attempt failed. */
  error?: { kind: string; message: string };
}

/** Where the records go. Passed down with the call rather than read from a
 *  module-global, so a test replaces it by handing in another one and two
 *  concurrent runs can never record into each other.
 *
 *  Both are awaited in place — the record of the request is a step of the turn
 *  (`TURN_STEPS`), between conversion and the stream — and both are expected
 *  to be contained by the caller: these are observers, and an observer that
 *  could fail a turn would not be one. */
export interface TurnRecorder {
  request(record: ModelRequestRecord): Promise<void>;
  response(record: ModelResponseRecord): Promise<void>;
}

/** Hand the converter's body to the recorder. Called by each converter with
 *  the object it is about to send, so "the body" is never reconstructed from
 *  BOS's own request — which is what makes the record evidence rather than a
 *  description. */
export async function recordSent(
  provider: string,
  api: ProviderApi,
  body: {
    model: string;
    messageId?: string;
    recorder?: TurnRecorder;
    attempt: number;
    startedAt: number;
    dropped?: string[];
  },
  sent: Record<string, unknown>,
): Promise<void> {
  if (!body.recorder) return;
  await body.recorder.request({
    ...(body.messageId ? { messageId: body.messageId } : {}),
    provider,
    api,
    model: body.model,
    body: sent,
    dropped: body.dropped ?? [],
    attempt: body.attempt,
    startedAt: body.startedAt,
  });
}
