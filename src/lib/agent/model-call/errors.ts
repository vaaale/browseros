import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { ProviderConfig } from "@/lib/agent/provider";
import { PROVIDERS } from "@/lib/agent/provider-meta";
import { logger } from "@/lib/logging";
import type { ProviderApi, TransportProbe } from "./types";

// Named failures of a model call (spec 056) — the one place for their wording.
// Each is prefixed with the provider ("naming the provider"), logged once
// (`agent.model-call`, warn) and thrown. An abort is neither: it is the caller
// stopping, and comes back as an abort.

export type ModelCallErrorKind =
  | "deadline"
  | "cut-off"
  | "cut-off-continuation-off"
  | "non-streamed"
  | "reasoning-only"
  | "budget-in-reasoning"
  | "budget-in-tool-call"
  | "budget-continuation-off"
  | "budget-exhausted"
  | "paused-continuation-off"
  | "request-too-large"
  | "count-failed"
  | "request-over-window"
  | "e2e-unscripted";

export class ModelCallError extends Error {
  constructor(
    readonly kind: ModelCallErrorKind,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ModelCallError";
  }
}

/** What a failure is reported against. */
export interface CallContext {
  config: ProviderConfig;
  api: ProviderApi;
  correlationId?: string;
  /** The caller's own signal: a Stop. */
  userSignal?: AbortSignal;
  /** The core's whole-call deadline, and its length. */
  deadline?: AbortSignal;
  deadlineMs?: number;
  /** The budget sent, if any. */
  maxTokens?: number;
  /** The counting endpoint, for a count that failed (count-failed). */
  endpoint?: string;
  /** The input budget a counted request had to fit (request-over-window). */
  windowTokens?: number;
}

function providerLabel(c: ProviderConfig): string {
  const label = PROVIDERS[c.provider]?.label ?? c.provider;
  return `${label}${c.baseUrl ? ` at ${c.baseUrl}` : ""} (${c.model})`;
}

function budgetText(ctx: CallContext): string {
  return ctx.maxTokens ? `${ctx.maxTokens} tokens` : "the provider's default output budget";
}

const MESSAGES: Record<ModelCallErrorKind, (ctx: CallContext, n?: number) => string> = {
  deadline: (ctx) => `no complete reply within ${(ctx.deadlineMs ?? 0) / 1000} s`,
  "cut-off": () => "The reply was cut off: the stream ended before the provider signalled completion",
  "cut-off-continuation-off": () =>
    "A reply was produced but the stream ended before the provider signalled completion; continuing a cut-off reply is off for this provider (Settings → AI Provider)",
  "non-streamed": () => "this server answered without streaming; BOS requires a provider that streams",
  "reasoning-only": () => "the model produced reasoning but no answer",
  "budget-in-reasoning": (ctx) =>
    `The reply was cut off at the output budget (${budgetText(ctx)}) inside the model's reasoning, before any answer; it cannot be continued`,
  "budget-in-tool-call": (ctx) =>
    `The reply was cut off at the output budget (${budgetText(ctx)}) inside the arguments of a tool call; it cannot be continued`,
  "budget-continuation-off": (ctx) =>
    `The reply was cut off at the output budget (${budgetText(ctx)}); continuing a cut-off reply is off for this provider (Settings → AI Provider)`,
  "budget-exhausted": (ctx, n) => `The reply is still unfinished after ${n} continuations of ${budgetText(ctx)}`,
  "request-too-large": (_ctx, bytes) =>
    `the provider refused the request as too large: the serialized request (${
      bytes === undefined ? "size unknown" : `~${bytes} bytes`
    }) exceeds the provider's body limit`,
  "count-failed": (ctx) =>
    `the request could not be counted — POST ${ctx.endpoint ?? "the counting endpoint"}. Compaction does not estimate a request it was set to count (Settings → AI Provider → Token counting)`,
  "request-over-window": (ctx, tokens) =>
    `the request is ${tokens ?? "?"} tokens after compaction, over the ${ctx.windowTokens ?? "?"} tokens it must fit — it was not sent`,
  "paused-continuation-off": () =>
    "The provider paused a long-running turn; continuing a reply is off for this provider (Settings → AI Provider)",
  "e2e-unscripted": () =>
    "refused: BOS_E2E_SCRIPTED is set, this call carries no `@@e2e` script, and with no API key and no base URL it would go to the provider's public endpoint unauthenticated. Script the run (an `@@e2e` line in its task) or configure a provider",
};

/** Build, log and return a named failure (the caller throws it). */
export function failure(kind: ModelCallErrorKind, ctx: CallContext, opts: { cause?: unknown; n?: number; bytes?: number } = {}): ModelCallError {
  const cause = opts.cause;
  const detail = cause instanceof Error && cause.message ? `: ${cause.message}` : "";
  // The single number a message renders: continuations (budget-exhausted) or
  // the measured request size (request-too-large). At most one is ever set.
  const figure = opts.n ?? opts.bytes;
  const error = new ModelCallError(kind, `${providerLabel(ctx.config)}: ${MESSAGES[kind](ctx, figure)}${detail}`, cause);
  logger().log({
    level: "warn",
    component: "agent.model-call",
    msg: error.message,
    data: { kind, api: ctx.api, provider: ctx.config.provider, model: ctx.config.model, correlationId: ctx.correlationId, ...(opts.bytes !== undefined ? { requestBytes: opts.bytes } : {}) },
    ...(cause instanceof Error ? { err: { message: cause.message, stack: cause.stack } } : {}),
  });
  return error;
}

function isAbortError(e: unknown): boolean {
  return e instanceof Anthropic.APIUserAbortError || e instanceof OpenAI.APIUserAbortError || (e instanceof Error && e.name === "AbortError");
}

function isProviderError(e: unknown): boolean {
  return (e instanceof Anthropic.APIError || e instanceof OpenAI.APIError) && !isAbortError(e);
}

/** A provider's request-too-large rejection (HTTP 413), read off the error
 *  itself: numeric `.status` (both SDKs expose it on their API error types)
 *  first, the message text as a last resort (a 413 with an empty body reads
 *  "413 status code (no body)"). The transport sets the probe flag directly from
 *  `res.status`, which is the authoritative signal; this exists so a 413 is
 *  still named even if the flag were somehow unset. */
function isRequestTooLargeError(e: unknown): boolean {
  const status = (e as { status?: unknown })?.status;
  if (typeof status === "number" && status === 413) return true;
  return e instanceof Error && e.message.includes("413");
}

/** Judge an attempt that did not complete — one that ended without its
 *  completion signal (`e` undefined) or whose request or stream threw. The
 *  order matters, because an abort ends the SDK iterator SILENTLY:
 *    1. the caller's signal fired → the abort itself (not a failure);
 *    2. the core's deadline fired → `deadline`;
 *    3. a provider refused the request as too large (HTTP 413) →
 *       `request-too-large`, carrying the measured serialized body size;
 *    4. another provider error (an error event, a 4xx/5xx) → unchanged;
 *    5. the server answered without streaming → `non-streamed`;
 *    6. the stream simply ended → `cut-off`;
 *    7. anything else (a reset, `terminated`, a body timeout): before the
 *       response started it propagates as it always did; after, it is a
 *       `cut-off` with its cause.
 *  The order itself is `verdictFor` below, so asking what an end MEANS and
 *  building the failure for it can never drift apart. */
export function judgeUnfinished(e: unknown, probe: TransportProbe, ctx: CallContext): unknown {
  switch (verdictFor(e, probe, ctx)) {
    case "abort":
      return e !== undefined && isAbortError(e) ? e : (ctx.userSignal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    case "deadline":
      return failure("deadline", ctx);
    case "request-too-large":
      return failure("request-too-large", ctx, { cause: e, bytes: probe.requestBytes });
    case "provider-error":
    case "rethrow":
      return e;
    case "non-streamed":
      return failure("non-streamed", ctx);
    case "cut-off":
      return e === undefined ? failure("cut-off", ctx) : failure("cut-off", ctx, { cause: e });
  }
}

/** The verdict of the order above, without building (or logging) a failure —
 *  so a caller can ask what an attempt's end MEANS before deciding to act on
 *  it. One list, read by both `judgeUnfinished` and `isDroppedStream`. */
type UnfinishedVerdict = "abort" | "deadline" | "request-too-large" | "provider-error" | "non-streamed" | "cut-off" | "rethrow";

function verdictFor(e: unknown, probe: TransportProbe, ctx: CallContext): UnfinishedVerdict {
  if (ctx.userSignal?.aborted) return "abort";
  if (ctx.deadline?.aborted) return "deadline";
  if (probe.requestTooLarge || (e !== undefined && isProviderError(e) && isRequestTooLargeError(e))) return "request-too-large";
  if (e !== undefined && isProviderError(e)) return "provider-error";
  if (probe.nonStreamed) return "non-streamed";
  if (e === undefined) return "cut-off";
  if (!probe.started) return "rethrow";
  return "cut-off";
}

/** Did this attempt's stream simply DROP — the one end-state a reply already
 *  produced can be continued from (spec 066)? A Stop, an expired deadline, a
 *  413 and a server that did not stream each end a stream without a completion
 *  signal too, and each keeps its own verdict: continuing one of those would
 *  spend a request on an answer the caller is no longer owed. */
export function isDroppedStream(probe: TransportProbe, ctx: CallContext): boolean {
  return verdictFor(undefined, probe, ctx) === "cut-off";
}
