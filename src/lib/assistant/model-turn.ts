import "server-only";
import { getProviderConfig } from "@/lib/agent/provider";
import { familyOf } from "@/lib/agent/provider-meta";
import { callModel } from "@/lib/agent/model-call";
import { estimateChatTokens, estimateToolsTokens } from "@/lib/agent/compaction/estimate";
import { compactionBudget, compactionLimits } from "@/lib/agent/compaction/v2";
import { countIfSupported, estimateRequest, measureRequest, rememberMeasure } from "@/lib/agent/compaction/measure";
import { failure } from "@/lib/agent/model-call/errors";
import type { ChatMessage } from "@/lib/assistant/messages";
import { logger } from "@/lib/logging";
import { insertInjections, renderInjections } from "./turn/injections";
import { beginTurn } from "./turn/pipeline";
import type { StreamTurn } from "./agent-loop";

// streamModelTurn — ONE streamed model turn over the conversation history.
// Compaction (022) runs here, above the one model call (spec 056): the
// compacted view is ephemeral (never persisted), and only conversation turns
// are compacted — a background call is a prompt in, an answer out.
// compactChatMessages contains (and logs) its own failures; anything that still
// escapes it fails the turn rather than silently sending the uncompacted
// transcript. Provider config is resolved per call so Settings changes apply
// immediately.

export const streamModelTurn: StreamTurn = async (opts) => {
  // The turn's remaining steps run through the sequencer the loop started, so
  // compaction, the insertion, the conversion, the record and the stream are
  // ordered against each other across all three layers (060 FR-001, T022a).
  const turn = opts.turn ?? beginTurn();
  const c = await getProviderConfig(opts.model);
  // 060 FR-015, the two halves of an injection, either side of compaction.
  //
  // RESERVE first: compaction is told how much room this turn's injections
  // will take, so it compacts to a budget that already accounts for them. The
  // reservation is measured with the compactor's own estimator, because a
  // second estimator that disagreed with the one spending the budget would be
  // worse than none.
  const injections = opts.injections ?? [];
  // RESERVE both terms: the turn's injections (inserted after compaction, so
  // compaction cannot summarise them away) AND the serialized tools array
  // (billed by the provider on every turn, never seen by compaction — closing
  // EHS-0030 / 023-tools-budget-reservation). Both share the estimator's
  // chars/token model so the two cannot disagree.
  const reservedEstimate = (injections.length ? estimateChatTokens("", renderInjections(injections)) : 0) + (opts.tools.length ? estimateToolsTokens(opts.tools) : 0);
  // Compaction is a PROVIDER call now, not a function call (060 FR-021): BOS's
  // own compactor is registered as the default implementation of the same
  // contract, so "an item's compactor" and "BOS's" are selected the same way
  // and the uninstall fallback is selection rather than rescue.
  //
  // No `if` and no direct call here. A run whose scope somehow has no
  // compactor sends the transcript as it stands — which is why
  // tests/agent/compaction-provider.test.ts asserts BOS's default is selected
  // for every owner and every run kind.
  // The reply's budget: the run's cap, never above the provider's own. Used
  // for compaction's accounting too, so the two cannot disagree about how
  // much room the reply needs.
  const cap = opts.maxOutputTokens;
  const budget = cap !== undefined && Number.isFinite(cap) && cap > 0 ? (c.maxTokens !== undefined ? Math.min(c.maxTokens, cap) : cap) : c.maxTokens;
  // One compaction, at a given token ratio (022 Amendment A, FR-027): the
  // reservation in the provider's tokens, and the budget — told to whichever
  // compactor is selected, the same number BOS's own would compute. A config
  // that cannot be read is logged and the field left out: BOS's compactor
  // treats that case as "leave as is" too.
  const compactAt = async (tokenRatio: number): Promise<ChatMessage[]> => {
    const reserved = Math.ceil(reservedEstimate * tokenRatio);
    let budgetTokens: number | undefined;
    try {
      budgetTokens = await compactionBudget({ maxOutputTokens: budget, maxInputTokens: c.maxInputTokens, reservedTokens: reserved });
    } catch (err) {
      logger().error("assistant.turn", "could not read the compaction config; the compactor is told no budget", err, { conversation: opts.conversationId });
    }
    return (
      (await opts.compact?.({
        conversationId: opts.conversationId,
        system: opts.system,
        messages: opts.messages,
        maxOutputTokens: budget,
        maxInputTokens: c.maxInputTokens,
        reservedTokens: reserved,
        ...(budgetTokens !== undefined ? { budgetTokens } : {}),
        tokenRatio,
        draft: opts.draft === true,
      })) ?? opts.messages
    );
  };
  // Count, correct, verify (022 Amendment A, FR-027). COUNT the whole request
  // once — system, messages with this turn's injections, tools — with the
  // provider's own endpoint; CORRECT compaction by the ratio of that count to
  // the estimate, so it decides where the provider's tokens reach a limit;
  // VERIFY by counting the request actually about to be sent. A provider that
  // does not count (off, a 404 under auto) is compacted exactly as before, at
  // ratio 1. A counting failure throws its named error and fails the turn —
  // nothing estimates in its place (FR-023).
  const requestOf = (messages: ChatMessage[]) => ({ system: opts.system, messages: insertInjections(messages, injections), tools: opts.tools });
  const countOpts = { signal: opts.signal, correlationId: opts.runId };
  const compacted = await turn.step("compaction", async () => {
    let limits: Awaited<ReturnType<typeof compactionLimits>>;
    try {
      limits = await compactionLimits({ maxOutputTokens: budget, maxInputTokens: c.maxInputTokens });
    } catch (err) {
      logger().error("assistant.turn", "could not read the compaction config; the request is not counted", err, { conversation: opts.conversationId });
      return compactAt(1);
    }
    if (!limits.enabled) return compactAt(1);
    const measure = await measureRequest(c, requestOf(opts.messages), { thresholdTokens: limits.clearAt, ...countOpts });
    if (measure.kind !== "counted") {
      rememberMeasure(opts.conversationId, { measure: "estimated", reason: measure.reason, estimated: measure.estimated });
      return compactAt(1);
    }
    let out = await compactAt(measure.ratio);
    let sent = out === opts.messages ? measure.counted : ((await countIfSupported(c, requestOf(out), countOpts)) ?? measure.counted);
    if (sent >= limits.hardAt) {
      // The ratio was the whole request's; what survived compaction is denser.
      // Once more, at the survivors' own ratio — then the count decides.
      const denser = sent / Math.max(1, estimateRequest(requestOf(out)));
      out = await compactAt(Math.max(measure.ratio, denser));
      sent = (await countIfSupported(c, requestOf(out), countOpts)) ?? sent;
    }
    const entry = { measure: "counted" as const, ratio: measure.ratio, countedBefore: measure.counted, countedAfter: sent, inputBudget: limits.inputBudget };
    rememberMeasure(opts.conversationId, entry);
    logger().log({ level: "info", component: "compaction", conversation: opts.conversationId, msg: "compaction.measured", data: entry });
    // A request known not to fit is never sent (FR-011): it would only come
    // back as the provider's context-length error.
    if (sent > limits.inputBudget) {
      throw failure("request-over-window", { config: c, api: familyOf(c.provider) === "anthropic" ? "anthropic-messages" : "chat-completions", correlationId: opts.runId, windowTokens: limits.inputBudget }, { n: sent });
    }
    return out;
  });
  // INSERT after: compaction never sees them, so it cannot summarise one away.
  const messages = await turn.step("injections-inserted", async () => insertInjections(compacted, injections));
  const result = await callModel({
    pipeline: turn,
    system: opts.system,
    messages,
    tools: opts.tools,
    signal: opts.signal,
    model: opts.model,
    correlationId: opts.runId,
    messageId: opts.messageId,
    ...(opts.sampling ? { sampling: opts.sampling } : {}),
    ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
    ...(budget !== c.maxTokens && budget !== undefined ? { maxTokens: budget } : {}),
    ...(opts.recorder ? { recorder: opts.recorder } : {}),
    cacheSystem: true,
    onDelta: (d) => opts.onDelta({ ...d, messageId: opts.messageId }),
    onContinuation: opts.onContinuation,
  });
  return { text: result.text, toolCalls: result.toolCalls, ...(result.usage ? { usage: result.usage } : {}) };
};
