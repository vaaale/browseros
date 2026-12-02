import "server-only";
import type { ChatMessage } from "@/lib/assistant/messages";
import { logger } from "@/lib/logging";
import { getProviderConfig, hasCredentials } from "@/lib/agent/provider";
import { readCompactionConfig, type CompactionConfig } from "./config";
import { charsForTokens, estimateChatTokens, estimateBudget, estimateTextTokens } from "./estimate";
import { countIfSupported } from "./measure";
import { readSidecar, emptySidecar } from "./sidecar";
import { renderView } from "./render";
import { applyHardLimitFallback } from "./truncate";

// v2 compaction entry point: the ONLY caller (src/lib/assistant/model-turn.ts)
// feeds the provider directly, so this operates natively on ChatMessage[] —
// no AI-SDK v3 prompt intermediate (that conversion, and the raw ai-sdk
// `withCompaction()` LanguageModel-wrapping path it existed for, are gone;
// nothing in the live app reaches that path anymore). The result is EPHEMERAL:
// it feeds one provider call only and is never persisted (the loop persists
// the original, uncompacted transcript).

const COMPONENT = "compaction";

function log(level: "debug" | "info" | "warn" | "error", convId: string, msg: string, data?: Record<string, unknown>, err?: unknown): void {
  logger().log({
    level,
    component: COMPONENT,
    conversation: convId,
    msg,
    ...(data ? { data } : {}),
    ...(err ? { err: err instanceof Error ? { message: err.message, ...(err.stack ? { stack: err.stack } : {}) } : { message: String(err) } } : {}),
  });
}

/** Block formations started in the background and not yet settled — so a
 *  test can wait for them instead of guessing a window (a 400 ms guess failed
 *  under load, 20 of 20). Production never awaits them. */
const formations = new Set<Promise<void>>();

function scheduleBlockFormation(convId: string, tokenRatio: number): Promise<void> {
  const p: Promise<void> = formBlocks(convId, tokenRatio).finally(() => formations.delete(p));
  formations.add(p);
  return p;
}

async function formBlocks(convId: string, tokenRatio: number): Promise<void> {
  try {
    // Dynamic import so the summarizer module (which pulls in the LLM stack)
    // is only loaded when actually needed.
    const mod = (await import("./summarize")) as {
      formNewBlocks?: (id: string, opts: { manual: boolean; tokenRatio?: number }) => Promise<unknown>;
    };
    if (!mod.formNewBlocks) return;
    log("info", convId, "blocks.scheduled");
    // Background work a reply never waits on: its failure is logged with its
    // cause, as before; the turn it was scheduled from has already been served.
    await mod.formNewBlocks(convId, { manual: false, tokenRatio }).catch((err: unknown) => log("error", convId, "blocks.form failed", undefined, err));
  } catch (err) {
    log("error", convId, "blocks.import failed", undefined, err);
  }
}

/** Resolves once every block formation started so far — and any it started in
 *  turn — has settled. Tests only. */
export async function _blockFormationsSettledForTests(): Promise<void> {
  while (formations.size) await Promise.allSettled([...formations]);
}

/** Compact a v2 transcript for one provider call. Returns the input unchanged
 *  when compaction is disabled / below threshold / errors. Never throws. */
/** THE input budget a compaction works to: the window (the provider's, or
 *  the config's assumed one when the provider reports none) less the reply's
 *  headroom and the turn's reserved injections. One function, so BOS's
 *  compactor and a provider compactor (told it as `budgetTokens`) cannot
 *  disagree about how much room there is. */
function budgetFrom(config: CompactionConfig, b: { maxOutputTokens?: number; maxInputTokens?: number; reservedTokens: number }): number {
  return estimateBudget({ maxTokens: b.maxOutputTokens, maxInputTokens: b.maxInputTokens, assumedContextTokens: config.assumedContextTokens }) - b.reservedTokens;
}

/** The limits a whole request is held to, in the provider's tokens — the
 *  input budget with NO reservation (a counted request already includes its
 *  tools and injections), and the clear and hard-limit points within it.
 *  For count, correct, verify (022 Amendment A, FR-027). Throws when the
 *  config cannot be read. */
export async function compactionLimits(b: { maxOutputTokens?: number; maxInputTokens?: number }): Promise<{ enabled: boolean; inputBudget: number; clearAt: number; hardAt: number }> {
  const config = await readCompactionConfig();
  const inputBudget = budgetFrom(config, { ...b, reservedTokens: 0 });
  return { enabled: config.enabled, inputBudget, clearAt: Math.floor(inputBudget * config.clearThreshold), hardAt: Math.floor(inputBudget * config.hardLimit) };
}

/** `budgetFrom`, reading the config. Throws when the config cannot be read. */
export async function compactionBudget(b: { maxOutputTokens?: number; maxInputTokens?: number; reservedTokens: number }): Promise<number> {
  return budgetFrom(await readCompactionConfig(), b);
}

// The share of the input budget a background prompt is packed to when the
// provider does NOT count (022 Amendment A, FR-026). The estimator counts 4
// chars per token, but a JSON-dense transcript costs more: a memory review
// that failed in production (c-mwhy5h08i7ag, 2026-11-15) was 9,995,222
// characters for 3,661,512 tokens — 2.73 chars per token, ~1.5x over the
// estimate. A prompt that is too small only costs one more call; one that is
// too large can never be sent, so the margin is wide. A counted provider needs
// none: its slice's own ratio is measured.
const BACKGROUND_PROMPT_FILL = 0.5;

/** How ONE background prompt — a memory review, a block summary — is sized. */
export interface BackgroundPromptPlan {
  /** Rendered characters of transcript one prompt may carry. */
  chars: number;
  measure: "counted" | "estimated";
  /** Whether a built prompt fits the window, by the provider's count. Always
   *  true for an estimated plan — its margin covers the estimator's error.
   *  Throws the named count-failed failure as the turn's counting does. */
  fits(system: string, prompt: string): Promise<boolean>;
}

/** Plan the background prompts that will carry `sample` — the rendered slice
 *  about to be chunked: THE input budget (the provider's window, or the
 *  assumed one, less the reply's headroom), less `reservedTokens` for the
 *  prompt's fixed parts. A counted provider (022 Amendment A) has the sample
 *  counted once and its own chars-per-token ratio applied, with no margin, and
 *  every built prompt counted before it is sent; otherwise the prompt is packed
 *  to BACKGROUND_PROMPT_FILL. A sample that fits even at twice its estimate is
 *  not counted. Throws when the window leaves no room at all, or the
 *  provider/compaction config cannot be read. */
export async function backgroundPromptPlan(reservedTokens: number, sample: string): Promise<BackgroundPromptPlan> {
  const provider = await getProviderConfig();
  const budget = await compactionBudget({ maxOutputTokens: provider.maxTokens, maxInputTokens: provider.maxInputTokens, reservedTokens });
  if (budget <= 0) {
    throw new Error(`the model's context window leaves no room for the prompt (input budget ${budget} tokens after the reply and ${reservedTokens} reserved)`);
  }
  const estimated: BackgroundPromptPlan = { chars: charsForTokens(budget * BACKGROUND_PROMPT_FILL), measure: "estimated", fits: async () => true };
  const sampleEstimate = estimateTextTokens(sample);
  if (sampleEstimate * 2 < budget) return estimated;
  const asPrompt = (system: string | undefined, text: string) => ({ ...(system ? { system } : {}), messages: [{ id: "background-prompt", role: "user" as const, content: text }] });
  const sampleCount = await countIfSupported(provider, asPrompt(undefined, sample));
  if (sampleCount === undefined) return estimated;
  const { inputBudget } = await compactionLimits({ maxOutputTokens: provider.maxTokens, maxInputTokens: provider.maxInputTokens });
  return {
    chars: charsForTokens(budget / Math.max(1e-6, sampleCount / Math.max(1, sampleEstimate))),
    measure: "counted",
    fits: async (system, prompt) => ((await countIfSupported(provider, asPrompt(system, prompt))) ?? 0) <= inputBudget,
  };
}

export async function compactChatMessages(
  convId: string,
  system: string,
  messages: ChatMessage[],
  maxOutputTokens?: number,
  maxInputTokens?: number,
  /** Tokens this turn needs for something compaction will never see — 060's
   *  context injections, inserted after this returns. Taken off the budget so
   *  an injection can neither be compacted away nor push the request past the
   *  window (FR-015). */
  reservedTokens = 0,
  /** This run persists nothing (059 FR-022, 060 FR-023a). A draft's compaction
   *  still RUNS — the model needs a view that fits — but writes no sidecar:
   *  the transcript writer was made inert for a draft, and a summary of that
   *  transcript is the same trace under another file name. */
  options: {
    draft?: boolean;
    /** Provider tokens per estimated token for this request (CompactionRequest
     *  .tokenRatio, 022 Amendment A): the budget is divided by it once, so
     *  every comparison below — in estimate units — lands where the provider's
     *  tokens reach the limit. 1 (or absent) when the provider does not count. */
    tokenRatio?: number;
  } = {},
): Promise<ChatMessage[]> {
  if (!convId || messages.length === 0) return messages;

  let config: CompactionConfig;
  try {
    config = await readCompactionConfig();
  } catch (err) {
    log("error", convId, "config.read failed", undefined, err);
    return messages;
  }
  if (!config.enabled) return messages;

  const tokenRatio = options.tokenRatio && options.tokenRatio > 0 ? options.tokenRatio : 1;
  const budget = Math.floor(budgetFrom(config, { maxOutputTokens, maxInputTokens, reservedTokens }) / tokenRatio);
  if (budget <= 0) {
    log("warn", convId, "budget.exhausted", { maxOutputTokens, maxInputTokens, assumedContextTokens: config.assumedContextTokens, reservedTokens });
    return messages;
  }

  const initialEst = estimateChatTokens(system, messages);
  const clearThresholdTokens = Math.floor(budget * config.clearThreshold);
  if (initialEst < clearThresholdTokens) return messages;

  try {
    const sidecar = (await readSidecar(convId)) ?? emptySidecar();
    const pinBudgetTokens = Math.floor(budget * config.pinBudgetFraction);
    const rendered = renderView(messages, sidecar, {
      keepToolResults: config.keepToolResults,
      unrecoverableTools: config.unrecoverableTools,
      pinBudgetTokens,
    });
    let finalMessages = rendered.messages;

    const layerOneEst = estimateChatTokens(system, finalMessages);
    const summarizeThresholdTokens = Math.floor(budget * config.summarizeThreshold);
    const hardLimitTokens = Math.floor(budget * config.hardLimit);

    // A DRAFT schedules no block formation (060 FR-023a). Everything above
    // this line is a read and a render — ephemeral, like the view it produces.
    // Block formation is the one step that WRITES, and a draft that left a
    // summary behind would make "a draft leaves no trace" false by a second
    // writer, exactly as the transcript would have before 059 made its writer
    // inert.
    // A provider config that cannot be read (a damaged provider.json) means no
    // summaries this turn — a CONTAINMENT, since summaries are background work
    // and the turn still compacts. It is logged with its cause: read silently
    // as "no credentials", summaries stopped with nothing saying why.
    const canSummarize =
      !options.draft &&
      (await hasCredentials().catch((err: unknown) => {
        log("error", convId, "summaries.unavailable", undefined, err);
        return false;
      }));
    if (canSummarize && layerOneEst >= summarizeThresholdTokens) {
      void scheduleBlockFormation(convId, tokenRatio);
    }

    // Layer 3: hard-limit fallback. Synchronous — a prompt over budget must
    // never reach the provider. The three-rung ladder lives in truncate.ts
    // (drop whole turns → collapse the oldest tool groups → emergency
    // force-clear); block formation (Layer 2/2b) never runs synchronously
    // inline here, only ever scheduled for the next render.
    if (layerOneEst >= hardLimitTokens) {
      const target = Math.max(1, Math.floor(budget * config.summarizeThreshold));
      const fallback = applyHardLimitFallback(finalMessages, {
        system,
        keepTailTurns: config.keepTailTurns,
        keepToolResults: config.keepToolResults,
        unrecoverableTools: config.unrecoverableTools,
        pinBudgetTokens,
        targetTokens: target,
        hardLimitTokens,
      });

      log(fallback.overBudget ? "error" : "warn", convId, "fallback.applied", {
        est: layerOneEst,
        afterEst: fallback.afterEst,
        budget,
        messagesBefore: fallback.messagesBefore,
        messagesAfter: fallback.messagesAfter,
        ...(fallback.collapsedGroups > 0 ? { collapsedGroups: fallback.collapsedGroups } : {}),
        ...(fallback.forceCleared > 0 ? { forceCleared: fallback.forceCleared } : {}),
        ...(fallback.overBudget ? { overBudget: true } : {}),
      });
      finalMessages = fallback.messages;
      if (canSummarize) void scheduleBlockFormation(convId, tokenRatio);
    }

    log("info", convId, "compaction.applied", {
      estBefore: initialEst,
      estAfter: estimateChatTokens(system, finalMessages),
      budget,
      tokenRatio,
      clearedResults: rendered.stats.clearedResults,
      blocksRendered: rendered.stats.blocksRendered,
      hardLimitFallback: layerOneEst >= hardLimitTokens,
      messagesBefore: messages.length,
      messagesAfter: finalMessages.length,
    });
    return finalMessages;
  } catch (err) {
    log("error", convId, "compactChatMessages.error", undefined, err);
    return messages;
  }
}
