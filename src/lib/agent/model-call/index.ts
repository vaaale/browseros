import "server-only";
import { DEFAULT_MAX_TOKENS, getProviderConfig, type ProviderConfig } from "@/lib/agent/provider";
import { familyOf, resolveMaxContinuations } from "@/lib/agent/provider-meta";
import { logger } from "@/lib/logging";
import { mergeAnthropicBlocks, streamAnthropic } from "./anthropic";
import { streamChatCompletions } from "./chat-completions";
import { streamResponses } from "./responses";
import { failure, isDroppedStream, judgeUnfinished, type CallContext } from "./errors";
import { recordSettled } from "./settled";
import { resolveSampling } from "@/lib/agent/sampling";
import { resolveReasoningEffort } from "@/lib/agent/reasoning";
import type { TurnStep } from "@/lib/assistant/turn/pipeline";
import { addUsage, type TokenUsage } from "./usage";
import { normaliseTranscript } from "./normalise";
import type { Attempt, AttemptBody, DeltaSink, ModelCallRequest, ModelCallResult, Prefill, ProviderApi, TransportProbe } from "./types";

// THE model call (spec 056): every text-generation request BOS sends goes
// through `callModel` — chat and sub-agent turns (via streamModelTurn, which
// compacts first), complete(), runToolLoop(), UI Preview generation, native web
// search and fetch. One streaming implementation per provider API; nothing else
// builds a provider client to generate text.
//
// It also decides how a reply ENDED, which no caller used to ask:
//   - complete                → the answer (an answer of reasoning only is a
//                               named failure, never returned as the answer);
//   - stopped at the budget   → continued from where it stopped, by an
//     in its text, paused        assistant prefill of the reply so far, up to
//     (Anthropic pause_turn),    the provider's setting (resolveMaxContinuations);
//     or DROPPED mid-reply       one mechanism for all three (spec 066).
//     (no completion signal)
//   - anything else           → a named failure (errors.ts), or the abort
//                               itself when the caller stopped.

export type { ModelCallRequest, ModelCallResult, ContinuationRecord, ProviderApi } from "./types";
export { ModelCallError, type ModelCallErrorKind } from "./errors";

const ADAPTERS: Record<ProviderApi, (c: ProviderConfig, body: AttemptBody, sink: DeltaSink, probe: TransportProbe) => Promise<Attempt>> = {
  "anthropic-messages": streamAnthropic,
  "chat-completions": streamChatCompletions,
  responses: streamResponses,
};

/** The API a provider is called through. A caller may move an OpenAI-family
 *  provider to the Responses API (native search); an Anthropic provider never
 *  moves. */
function chooseApi(c: ProviderConfig, requested: ProviderApi | undefined): ProviderApi {
  if (familyOf(c.provider) === "anthropic") return "anthropic-messages";
  if (c.provider === "openai-responses" || requested === "responses") return "responses";
  return "chat-completions";
}

/** Text deltas are passed on minus any trailing whitespace, which is held
 *  until more text follows. If the reply is continued the held whitespace is
 *  dropped — the prefill was trimmed (Anthropic rejects one ending in
 *  whitespace) and the model writes whatever whitespace comes next — so what a
 *  viewer saw is always exactly the joined text the caller receives. */
class TextHoldback {
  private held = "";
  constructor(private readonly emit: (delta: string) => void) {}
  push(delta: string): void {
    const all = this.held + delta;
    const kept = all.replace(/\s+$/, "");
    this.held = all.slice(kept.length);
    if (kept) this.emit(kept);
  }
  flush(): void {
    if (this.held) this.emit(this.held);
    this.held = "";
  }
}

function combineSignals(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const present = signals.filter((s): s is AbortSignal => !!s);
  return present.length > 1 ? AbortSignal.any(present) : present[0];
}

/** Run one of the turn's steps, when this call is part of a turn. A call that
 *  is not a conversation turn (a title, a summary) has no pipeline and simply
 *  does the work — the nine-step order is about a turn, not about every
 *  request BOS makes. */
function step<T>(req: ModelCallRequest, name: TurnStep, run: () => Promise<T>): Promise<T> {
  return req.pipeline ? req.pipeline.step(name, run) : run();
}

export async function callModel(req: ModelCallRequest): Promise<ModelCallResult> {
  const c = await getProviderConfig(req.model);
  const api = chooseApi(c, req.api);
  const maxTokens = req.maxTokens ?? c.maxTokens;
  const budget = api === "anthropic-messages" ? (maxTokens ?? DEFAULT_MAX_TOKENS) : maxTokens;
  const allowed = resolveMaxContinuations(c);
  const deadline = req.deadlineMs ? AbortSignal.timeout(req.deadlineMs) : undefined;
  const signal = combineSignals(req.signal, deadline);
  const ctx: CallContext = {
    config: c,
    api,
    correlationId: req.correlationId,
    userSignal: req.signal,
    deadline,
    deadlineMs: req.deadlineMs,
    maxTokens: budget,
  };
  // The e2e rig scripts its runs and configures no provider: a call that
  // reaches here unscripted would go to the vendor's public endpoint with no
  // credentials (the Anthropic client sends the key "MISSING"). Refused before
  // any request, so no e2e run reaches an external host by accident. A
  // configured provider (the opt-in live check sets a base URL) is unaffected.
  if (process.env.BOS_E2E_SCRIPTED === "1" && !c.apiKey && !c.baseUrl) throw failure("e2e-unscripted", ctx);
  const messages = normaliseTranscript(req.messages);
  // Three sources, lowest first: what Settings declared for this provider,
  // what a `runOptions` provider supplied, what the run body asked for. The
  // loop already settled the last two; this adds the floor (060 FR-016a).
  const sampling = resolveSampling(c.sampling, req.sampling);
  // Two sources, lowest first: what Settings declared for this provider, and
  // what the call asked for — which for a chat turn is the conversation's own
  // override, already resolved where the run started (065 FR-006). The floor
  // is added here for the same reason sampling's is: every caller of
  // `callModel` gets the provider default without having to remember it.
  const reasoningEffort = resolveReasoningEffort(c.reasoningEffort, req.reasoningEffort);

  // The reply so far: continueFrom's text (FR-015), then each attempt's.
  let soFar = req.continueFrom ?? "";
  let blocks: Record<string, unknown>[] = soFar ? [{ type: "text", text: soFar }] : [];
  let reasoning = "";
  let usage: TokenUsage | undefined;
  for (let n = 0; ; n++) {
    const probe: TransportProbe = { started: false, nonStreamed: false };
    const hold = new TextHoldback((delta) => req.onDelta?.({ kind: "text", delta }));
    // When the provider's first output arrived — text or reasoning — for the
    // record's time to first token. Taken here, as it arrives, not where the
    // holdback releases it.
    let firstTokenAt: number | undefined;
    const arrived = () => {
      if (firstTokenAt === undefined) firstTokenAt = Date.now();
    };
    const sink: DeltaSink = {
      text: (delta) => {
        arrived();
        hold.push(delta);
      },
      reasoning: (delta) => {
        arrived();
        req.onDelta?.({ kind: "reasoning", delta });
      },
    };
    const prefill: Prefill | undefined =
      soFar.trim() || blocks.length ? { text: soFar, ...(api === "anthropic-messages" ? { anthropicBlocks: blocks } : {}) } : undefined;
    const startedAt = Date.now();
    let a: Attempt;
    try {
      a = await ADAPTERS[api](
        c,
        {
          model: c.model,
          system: req.system,
          messages,
          tools: req.tools ?? [],
          toolChoice: req.toolChoice,
          nativeTools: req.nativeTools,
          maxTokens,
          cacheSystem: req.cacheSystem,
          prefill,
          correlationId: req.correlationId,
          signal,
          messageId: req.messageId,
          recorder: req.recorder,
          pipeline: req.pipeline,
          sampling,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          attempt: n,
          startedAt,
        },
        sink,
        probe,
      );
    } catch (e) {
      const failed = judgeUnfinished(e, probe, ctx);
      await step(req, "record-response", () => recordSettled(req, n, startedAt, { error: failed }, firstTokenAt));
      throw failed;
    }
    // A stream that ended without the provider's completion signal (spec 066).
    // A DROPPED stream that produced reply text is the same situation a budget
    // stop signals cleanly — a self-hosted server that stalls, OOMs or times
    // out its keep-alive just doesn't say so — so it goes on to the one
    // continuation mechanism below. Everything else keeps the hard failure it
    // had: a Stop, a deadline, a 413 or a non-streamed answer (isDroppedStream),
    // and a stream with nothing to prefill — no text, or a last unit that was
    // reasoning or a partial tool call — stay `cut-off`.
    const droppedMidReply = () => a.lastOutput === "text" && a.text.trim() !== "" && isDroppedStream(probe, ctx);
    if (a.end === "no-signal" && !droppedMidReply()) {
      const failed = judgeUnfinished(undefined, probe, ctx);
      await step(req, "record-response", () => recordSettled(req, n, startedAt, { error: failed }, firstTokenAt));
      throw failed;
    }
    // The attempt itself settled, whether or not the REPLY is finished: a
    // continued reply is several requests, and a record that only fired on the
    // last one would under-count what the turn cost (060 FR-014).
    await step(req, "record-response", () => recordSettled(req, n, startedAt, { attempt: a }, firstTokenAt));

    soFar = (soFar ? soFar.trimEnd() : "") + a.text;
    if (a.native.api === "anthropic-messages") blocks = mergeAnthropicBlocks(blocks, a.native.content);
    reasoning += a.reasoning;
    usage = addUsage(usage, a.usage);

    if (a.end === "complete") {
      hold.flush();
      if (!soFar.trim() && a.toolCalls.length === 0 && reasoning.trim()) throw failure("reasoning-only", ctx);
      return {
        text: soFar,
        reasoning,
        toolCalls: a.toolCalls,
        stop: a.toolCalls.length ? "tool_calls" : "end",
        ...(usage ? { usage } : {}),
        continuations: n,
        native: a.native.api === "anthropic-messages" ? { api: "anthropic-messages", content: blocks } : a.native,
      };
    }

    // Stopped at the budget, dropped mid-reply, or paused: can it be continued?
    if (a.end === "length") {
      if (a.toolCalls.length || a.lastOutput === "tool") throw failure("budget-in-tool-call", ctx);
      if (a.lastOutput !== "text" || !soFar.trim()) throw failure("budget-in-reasoning", ctx);
      if (allowed === 0) throw failure("budget-continuation-off", ctx);
    } else if (a.end === "no-signal") {
      if (allowed === 0) throw failure("cut-off-continuation-off", ctx);
    } else if (allowed === 0) {
      throw failure("paused-continuation-off", ctx);
    }
    if (n === allowed) throw failure("budget-exhausted", ctx, { n: allowed });
    logger().info("agent.model-call", "reply continued", {
      provider: c.provider,
      api,
      model: c.model,
      continuation: n + 1,
      of: allowed,
      budget,
      reason: a.end,
      chars: soFar.length,
      correlationId: req.correlationId,
    });
    req.onContinuation?.({ continuation: n + 1, of: allowed, ...(budget ? { budget } : {}) });
  }
}
