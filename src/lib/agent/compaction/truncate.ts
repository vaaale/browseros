import type { ChatMessage } from "@/lib/assistant/messages";
import { estimateChatTokens } from "./estimate";
import { findKeepPairsCutIndex, findTailCutIndex, findToolGroups, protectedTurnMessageIds } from "./turns";
import { computeLayer1Placeholders, elideToolResult } from "./render";

// Layer 3: the synchronous hard-limit fallback. Pure — split out of v2.ts so
// it (and its pair-completeness/pinned-turn-awareness invariants) can be unit
// tested without pulling in v2.ts's heavier imports (config/logging).
//
// The fallback is a three-rung ladder, least destructive first
// (applyHardLimitFallback drives it; v2.ts only logs the outcome):
//
//   1. truncateChatTail      — drop whole turns off the front.
//   2. collapseOldToolGroups — drop the OLDEST tool call/result groups from
//                              inside the surviving span.
//   3. forceClearAll         — placeholder every tool result, newest included.
//
// Rung 2 exists because rung 1 can only cut at turn boundaries, and an agentic
// run has almost no turn boundaries: production conversation c-muh7p5rvhbsf ran
// two user turns and ~600k tokens, so `findTailCutIndex` returned index 0 and
// rung 1 dropped literally nothing on every attempt (messagesBefore ===
// messagesAfter in every log line) — handing straight to rung 3, which wipes
// the results the model asked for THIS step while leaving the pinned history
// that caused the overflow. Rung 2 reverses that priority: old context goes
// first, the live working set is the last thing touched.

/** Keep the first user message + the largest recent tail that fits
 *  `targetTokens`. Pair-safe by construction — findTailCutIndex only ever
 *  cuts at turn boundaries, so a tool-call/result pair is never split. */
export function truncateChatTail(messages: ChatMessage[], keepTailTurns: number, targetTokens: number): ChatMessage[] {
  if (messages.length <= 1) return messages;
  const firstUserIdx = messages.findIndex((m) => m.role === "user");
  const first = firstUserIdx >= 0 ? messages[firstUserIdx] : null;
  const firstTokens = first ? estimateChatTokens("", [first]) : 0;
  const remaining = Math.max(0, targetTokens - firstTokens);
  const start = findTailCutIndex(messages, keepTailTurns, 1, remaining);
  const tail = messages.slice(Math.max(start, firstUserIdx + 1));
  return first ? [first, ...tail] : tail;
}

/** Replaces a collapsed group's tool calls. Keeps the trace (which tools ran)
 *  the way Layer 1's placeholder does, so the model can tell the difference
 *  between "never called it" and "called it, the output is gone". */
export function toolGroupElidedMarker(toolNames: string[]): string {
  return `<tool_calls_elided:${toolNames.join(",")}>arguments and output elided to save context — re-run if needed</tool_calls_elided>`;
}

export interface CollapseOptions {
  system: string;
  keepToolResults: number;
  unrecoverableTools: string[];
  pinBudgetTokens?: number;
  targetTokens: number;
}

/**
 * Rung 2 — drop the oldest tool call/result groups from inside the surviving
 * span until the transcript fits `targetTokens`.
 *
 * Collapsing a group removes its result messages outright and strips the
 * `toolCalls` off its assistant message (leaving that assistant's own text plus
 * a marker). That is strictly stronger than Layer 1's placeholdering, which
 * only blanks result CONTENT and never touches tool-call ARGUMENTS — one
 * `file_write` in the production transcript carried an 8,980-token HTML payload
 * in its arguments that no amount of Layer 1 clearing could reach.
 *
 * Never collapses a protected turn (the capped first-turn pin, or an
 * `unrecoverableTools` turn) or the most recent `keepToolResults` groups, which
 * are the live working set.
 */
export function collapseOldToolGroups(messages: ChatMessage[], opts: CollapseOptions): { messages: ChatMessage[]; collapsed: number } {
  let current = messages;
  if (estimateChatTokens(opts.system, current) <= opts.targetTokens) return { messages: current, collapsed: 0 };

  const protectedIds = protectedTurnMessageIds(messages, opts.unrecoverableTools, opts.pinBudgetTokens);
  const keepCut = findKeepPairsCutIndex(messages, opts.keepToolResults);
  const candidates = findToolGroups(messages).filter((g) => {
    if (g.assistantIndex >= keepCut) return false; // inside the live working set
    if (protectedIds.has(g.assistantId)) return false;
    for (const rid of g.resultIds) if (protectedIds.has(rid)) return false;
    return true;
  });

  let collapsed = 0;
  for (const group of candidates) {
    if (estimateChatTokens(opts.system, current) <= opts.targetTokens) break;
    current = current.flatMap((m) => {
      if (group.resultIds.has(m.id)) return [];
      if (m.id !== group.assistantId) return [m];
      const text = m.content?.trim() ? `${m.content.trim()}\n` : "";
      const collapsedMsg: ChatMessage = { ...m, content: `${text}${toolGroupElidedMarker(group.toolNames)}` };
      delete collapsedMsg.toolCalls;
      return [collapsedMsg];
    });
    collapsed++;
  }

  return { messages: current, collapsed };
}

/** Emergency third rung, when truncating and collapsing still don't fit (e.g.
 *  one oversized tool result inside the live working set): force-placeholder
 *  every tool result, including the normally-protected recent ones — but
 *  `unrecoverableTools` protection still applies even here. */
export function forceClearAll(
  messages: ChatMessage[],
  unrecoverableTools: string[],
  pinBudgetTokens?: number,
): { messages: ChatMessage[]; cleared: number } {
  const protectedIds = protectedTurnMessageIds(messages, unrecoverableTools, pinBudgetTokens);
  const placeholders = computeLayer1Placeholders(messages, { keepToolResults: 0, unrecoverableTools }, {}, protectedIds);
  let cleared = 0;
  const out = messages.map((m) => {
    const ph = placeholders.get(m.id);
    if (ph === undefined) return m;
    cleared++;
    return elideToolResult(m, ph);
  });
  return { messages: out, cleared };
}

export interface HardLimitFallbackOptions {
  system: string;
  keepTailTurns: number;
  keepToolResults: number;
  unrecoverableTools: string[];
  pinBudgetTokens?: number;
  /** What the ladder aims for (budget * summarizeThreshold). */
  targetTokens: number;
  /** What it must get under (budget * hardLimit). */
  hardLimitTokens: number;
}

export interface HardLimitFallbackResult {
  messages: ChatMessage[];
  afterEst: number;
  messagesBefore: number;
  messagesAfter: number;
  collapsedGroups: number;
  forceCleared: number;
  /** True when even the emergency rung couldn't get under the hard limit. */
  overBudget: boolean;
}

/** Run the full Layer 3 ladder, stopping at the first rung that fits. Pure —
 *  v2.ts owns the config read and the logging around it. */
export function applyHardLimitFallback(messages: ChatMessage[], opts: HardLimitFallbackOptions): HardLimitFallbackResult {
  let out = truncateChatTail(messages, opts.keepTailTurns, opts.targetTokens);
  let afterEst = estimateChatTokens(opts.system, out);
  let collapsedGroups = 0;
  let forceCleared = 0;

  if (afterEst >= opts.hardLimitTokens) {
    const collapse = collapseOldToolGroups(out, {
      system: opts.system,
      keepToolResults: opts.keepToolResults,
      unrecoverableTools: opts.unrecoverableTools,
      pinBudgetTokens: opts.pinBudgetTokens,
      targetTokens: opts.targetTokens,
    });
    out = collapse.messages;
    collapsedGroups = collapse.collapsed;
    afterEst = estimateChatTokens(opts.system, out);
  }

  if (afterEst >= opts.hardLimitTokens) {
    const forced = forceClearAll(out, opts.unrecoverableTools, opts.pinBudgetTokens);
    out = forced.messages;
    forceCleared = forced.cleared;
    afterEst = estimateChatTokens(opts.system, out);
  }

  return {
    messages: out,
    afterEst,
    messagesBefore: messages.length,
    messagesAfter: out.length,
    collapsedGroups,
    forceCleared,
    overBudget: afterEst >= opts.hardLimitTokens,
  };
}
