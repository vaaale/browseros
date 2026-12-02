import "server-only";
import type { ChatMessage } from "@/lib/assistant/messages";
import { estimateChatTokens } from "./estimate";

// Turn-boundary helpers, native to ChatMessage[]. A "turn" = one user message
// through (not including) the next user message — the same atomic unit used
// throughout the compaction redesign (blocks, eviction, the live tail), so
// every layer aligns to the same cuts and a tool-call/result pair is never
// split (tool messages never start a turn).

/** Indices where each turn begins (each is a "user"-role message), ascending. */
export function turnStarts(messages: ChatMessage[]): number[] {
  const starts: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "user") starts.push(i);
  }
  return starts;
}

/** The id of the first user message in the transcript — the "original
 *  intent," re-derived fresh every call rather than persisted. Safe: edit-
 *  resubmit only ever truncates the newest turn onward, so the only way the
 *  first turn changes is the user editing it away, at which point the new
 *  first message is correctly the new pinned intent. */
export function firstUserMessageId(messages: ChatMessage[]): string | undefined {
  return messages.find((m) => m.role === "user")?.id;
}

/** Ids of every protected message: the first turn (original intent), plus
 *  every tool group that called a tool in `unrecoverableTools`. Protected
 *  messages are never placeholdered (Layer 1), collapsed or force-cleared
 *  (Layer 3), and a turn holding one is never grouped into a block (Layer 2).
 *
 *  The first-turn pin is CAPPED by `pinBudgetTokens` when one is given. It used
 *  to be unconditional — pin the whole turn, whatever it cost — which deadlocks
 *  compaction outright as soon as one turn outgrows the context window: nothing
 *  can reclaim it, so every later turn is squeezed into whatever is left, and
 *  once that runs out the model stops seeing even the tool results it just
 *  asked for. Production conversation c-muh7p5rvhbsf pinned 283,113 tokens
 *  against a 229,272-token budget and never recovered
 *  (tests/agent/compaction-oversized-turn.test.ts).
 *
 *  Capping walks the turn oldest-first and keeps pinning while the running cost
 *  fits. The user message is pinned unconditionally and does not consume the
 *  cap: it IS the original intent, it is cheap, and losing it is the one
 *  outcome this pin exists to prevent. A message that does not fit is skipped
 *  rather than ending the walk, so cheap trailing messages (an assistant's
 *  closing summary) still make it in behind an oversized tool result.
 *
 *  `unrecoverableTools` groups are NOT capped: naming a tool there is an
 *  explicit "never lose this" from the operator, and Layer 3's emergency pass
 *  already honours it unconditionally. What it keeps is the GROUP that made the
 *  call (the assistant message and its results), never the rest of the turn:
 *  an agentic run is one turn, so protecting the turn let one `skill_load`
 *  make a run's every sub-agent result untouchable — c-mw39frz3bubn held 350K
 *  of scout results that way against a 317K budget
 *  (tests/agent/compaction-unrecoverable-group.test.ts). */
export function protectedTurnMessageIds(
  messages: ChatMessage[],
  unrecoverableTools: string[],
  pinBudgetTokens?: number,
): Set<string> {
  const protectedIds = new Set<string>();
  const starts = turnStarts(messages);
  if (starts.length === 0) return protectedIds;
  const unrecoverable = new Set(unrecoverableTools);
  for (let t = 0; t < starts.length; t++) {
    const from = starts[t];
    const to = t + 1 < starts.length ? starts[t + 1] : messages.length;
    const turnMsgs = messages.slice(from, to);
    // Whole groups, for the same reason the cap below charges whole groups: a
    // protected assistant over clearable results is a half-pinned group that
    // Layer 3 can neither collapse nor keep intact.
    const groups = findToolGroups(turnMsgs);
    for (const g of groups) {
      const assistant = turnMsgs[g.assistantIndex];
      if (!(assistant.toolCalls ?? []).some((tc) => unrecoverable.has(tc.function.name))) continue;
      protectedIds.add(g.assistantId);
      for (const rid of g.resultIds) protectedIds.add(rid);
    }
    if (t !== 0) continue;

    if (pinBudgetTokens === undefined) {
      for (const m of turnMsgs) protectedIds.add(m.id);
      continue;
    }
    // Charge whole TOOL GROUPS, never individual messages. Charging per message
    // pins the cheap assistant shell and drops its expensive results, which
    // leaves a half-pinned group that nothing downstream can act on: Layer 1
    // would clear results under a pinned assistant, and Layer 3 would refuse to
    // collapse the group because its assistant is protected — so the cap would
    // free no space at all. A group already protected above is not charged.
    const byAssistantId = new Map(groups.map((g) => [g.assistantId, g]));
    const ownedResults = new Set<string>();
    for (const g of groups) for (const rid of g.resultIds) ownedResults.add(rid);

    let spent = 0;
    for (const m of turnMsgs) {
      // The user message is pinned whatever it costs, but is still charged, so
      // the pinned total can only exceed the cap when that message alone does.
      if (m.role === "user") {
        protectedIds.add(m.id);
        spent += estimateChatTokens("", [m]);
        continue;
      }
      if (ownedResults.has(m.id)) continue; // priced with its group's assistant
      if (protectedIds.has(m.id)) continue; // an unrecoverable group, kept uncharged
      const group = byAssistantId.get(m.id);
      const unit = group ? [m, ...turnMsgs.filter((x) => group.resultIds.has(x.id))] : [m];
      const cost = estimateChatTokens("", unit);
      if (spent + cost > pinBudgetTokens) continue;
      for (const u of unit) protectedIds.add(u.id);
      spent += cost;
    }
  }
  return protectedIds;
}

/** One assistant tool-call message together with every tool-result message
 *  answering it — the indivisible unit for anything that adds or removes tool
 *  traffic wholesale. Splitting one leaves an orphan `tool_result` (or a
 *  `tool_use` with no reply), which every provider rejects. */
export interface ToolGroup {
  assistantIndex: number;
  assistantId: string;
  resultIds: Set<string>;
  toolNames: string[];
}

/** Every tool group in `messages`, in transcript order. */
export function findToolGroups(messages: ChatMessage[]): ToolGroup[] {
  const groups: ToolGroup[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "assistant" || !m.toolCalls?.length) continue;
    const callIds = new Set(m.toolCalls.map((tc) => tc.id));
    const resultIds = new Set<string>();
    for (let j = i + 1; j < messages.length; j++) {
      const r = messages[j];
      if (r.role === "tool" && r.toolCallId && callIds.has(r.toolCallId)) resultIds.add(r.id);
    }
    groups.push({
      assistantIndex: i,
      assistantId: m.id,
      resultIds,
      toolNames: [...new Set(m.toolCalls.map((tc) => tc.function.name))],
    });
  }
  return groups;
}

/** Map every assistant tool-call id to its tool name, so a role:"tool" result
 *  message (which only carries a toolCallId) can be resolved back to what
 *  tool produced it. */
export function buildToolNameIndex(messages: ChatMessage[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const tc of m.toolCalls ?? []) index.set(tc.id, tc.function.name);
  }
  return index;
}

/** Layer 1's recency window: the message index at/after which every tool-
 *  call/result pair is preserved verbatim. Everything before is eligible for
 *  clearing. Counts backwards by assistant messages carrying tool calls
 *  (ported from view.ts's findKeepPairsCut). */
export function findKeepPairsCutIndex(messages: ChatMessage[], keepN: number): number {
  if (keepN <= 0) return messages.length;
  let pairsSeen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant" || !m.toolCalls?.length) continue;
    pairsSeen++;
    if (pairsSeen >= keepN) return i;
  }
  return 0;
}

/** The start index of the live, always-verbatim tail: grows backwards turn by
 *  turn while EITHER the minimum turn count OR the token budget target still
 *  wants more (same "whichever is larger" rule as the old findTailStart), then
 *  lands on the resulting turn boundary. Turns are inherently tool-group-safe
 *  (a tool message never starts a turn), so no separate pair-realignment walk
 *  is needed the way the old message-granularity version required. */
export function findTailCutIndex(
  messages: ChatMessage[],
  keepTailTurns: number,
  tailBudgetFraction: number,
  budget: number,
): number {
  const starts = turnStarts(messages);
  if (starts.length === 0) return 0;
  const tailTokenTarget = Math.floor(budget * tailBudgetFraction);
  let turnsTaken = 0;
  let tailTokens = 0;
  let cutTurn = starts.length;
  for (let t = starts.length - 1; t >= 0; t--) {
    const takeMoreForMin = turnsTaken < keepTailTurns;
    const takeMoreForBudget = tailTokens < tailTokenTarget;
    if (!takeMoreForMin && !takeMoreForBudget) break;
    const from = starts[t];
    const to = t + 1 < starts.length ? starts[t + 1] : messages.length;
    tailTokens += estimateChatTokens("", messages.slice(from, to));
    turnsTaken++;
    cutTurn = t;
  }
  return cutTurn < starts.length ? starts[cutTurn] : messages.length;
}
