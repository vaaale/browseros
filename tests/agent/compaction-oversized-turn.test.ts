// Reproduction — production conversation c-muh7p5rvhbsf ("High capacity adult
// diaper research", container bos-alex, 2026-09-25). A two-turn agentic run
// deadlocked compaction completely: every tool result the agent received from
// message 19 onward came back elided, down to a 235-token file_list.
//
// The logged evidence, repeated on every turn of the run:
//
//   fallback.applied {"est":616955,"afterEst":297254,"budget":229272,
//                     "messagesBefore":27,"messagesAfter":27,
//                     "forceCleared":9,"overBudget":true}
//
// Two structural defects, both reproduced below:
//
//  1. `protectedTurnMessageIds` pinned the ENTIRE first turn unconditionally.
//     That turn carried four sub-agent results (87,894 / 41,492 / 51,279 /
//     81,743 est tokens) = 283,113 tokens — 1.23x the whole 229,272 budget.
//     No layer could ever reclaim it, so `afterEst` stayed above budget no
//     matter what else was thrown away.
//
//  2. `truncateChatTail` cuts only at turn boundaries (`findTailCutIndex`
//     walks `turnStarts`, i.e. user messages). The run had two turns and
//     `keepTailTurns` was 4, so the cut landed at index 0 and NOTHING was
//     dropped — `messagesBefore === messagesAfter` in every single log line.
//     An agentic run puts ~all of its volume inside one turn, where Layer 3
//     had no lever at all.
//
//   npm run test:unit -- tests/agent/compaction-oversized-turn.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";

import type { ChatMessage } from "../../src/lib/assistant/messages";
import { protectedTurnMessageIds } from "../../src/lib/agent/compaction/turns";
import { renderView } from "../../src/lib/agent/compaction/render";
import { collapseOldToolGroups, applyHardLimitFallback } from "../../src/lib/agent/compaction/truncate";
import { estimateChatTokens } from "../../src/lib/agent/compaction/estimate";
import { emptySidecar } from "../../src/lib/agent/compaction/sidecar";

// The production budget: provider maxInputTokens 262040 - maxTokens 32768.
const BUDGET = 229_272;
const HARD_LIMIT = Math.floor(BUDGET * 0.92); // 210,930
const TARGET = Math.floor(BUDGET * 0.75); // 171,954
const PIN_BUDGET = Math.floor(BUDGET * 0.25); // 57,318

let seq = 0;
const id = (p: string) => `${p}_${++seq}`;

/** Body sized to a given estimated token count (estimate.ts: 4 chars/token). */
const sized = (tokens: number) => "x".repeat(tokens * 4);

function user(text: string): ChatMessage {
  return { id: id("user"), role: "user", content: text };
}

function assistantCalls(calls: { name: string; argTokens?: number }[], text = ""): { message: ChatMessage; callIds: string[] } {
  const callIds = calls.map(() => id("call"));
  return {
    callIds,
    message: {
      id: id("asst"),
      role: "assistant",
      content: text,
      toolCalls: calls.map((c, i) => ({
        id: callIds[i],
        type: "function" as const,
        function: { name: c.name, arguments: c.argTokens ? JSON.stringify({ body: sized(c.argTokens) }) : "{}" },
      })),
    },
  };
}

function toolRes(callId: string, tokens: number, marker: string): ChatMessage {
  return { id: id("tool"), role: "tool", content: `${marker}:${sized(tokens)}`, toolCallId: callId };
}

/**
 * The conversation as it stood at the end of the run (messages 0..32): a
 * 283k-token first turn, then a second turn whose recent tool results are
 * small — the ones the agent kept being told were elided.
 */
function buildDiaperConversation(): ChatMessage[] {
  seq = 0;
  const out: ChatMessage[] = [];

  // ── Turn 1: the deep-research fan-out (est 283,113 tokens) ────────────────
  out.push(user("I like big thick adult diapers with a large absorption capacity (> 10 L)."));
  const skill = assistantCalls([{ name: "skill_load" }]);
  out.push(skill.message, toolRes(skill.callIds[0], 6_747, "SKILL"));
  const scouts = assistantCalls([{ name: "agent_delegate" }, { name: "agent_delegate" }, { name: "agent_delegate" }], "Dispatching three scouts.");
  out.push(
    scouts.message,
    toolRes(scouts.callIds[0], 87_894, "SCOUT_ALPHA"),
    toolRes(scouts.callIds[1], 41_492, "SCOUT_BETA"),
    toolRes(scouts.callIds[2], 51_279, "SCOUT_CHARLIE"),
  );
  const harvest = assistantCalls([{ name: "agent_delegate" }], "All three scouts are back.");
  out.push(harvest.message, toolRes(harvest.callIds[0], 81_743, "HARVESTER"));
  const write = assistantCalls([{ name: "file_write", argTokens: 8_980 }], "Building the report.");
  out.push(write.message, toolRes(write.callIds[0], 12, "WROTE"));

  // ── Turn 2: the follow-up, where every result came back elided ────────────
  out.push(user("Next, find the ones that give the most pronounced front bulge."));
  const searches = assistantCalls(
    [{ name: "web_search" }, { name: "web_search" }, { name: "web_search" }, { name: "web_search" }],
    "The delegation results keep getting elided — falling back to direct search.",
  );
  out.push(
    searches.message,
    toolRes(searches.callIds[0], 2_950, "SEARCH_1"),
    toolRes(searches.callIds[1], 3_289, "SEARCH_2"),
    toolRes(searches.callIds[2], 3_780, "SEARCH_3"),
    toolRes(searches.callIds[3], 3_889, "SEARCH_4"),
  );
  const list = assistantCalls([{ name: "file_list" }], "Checking the write landed.");
  out.push(list.message, toolRes(list.callIds[0], 235, "FILE_LIST"));

  return out;
}

const contentOf = (ms: ChatMessage[], marker: string) => ms.find((m) => m.content?.startsWith(`${marker}:`))?.content;

test("defect 1: the first turn alone exceeds the whole budget and was pinned in full", () => {
  const convo = buildDiaperConversation();
  const firstTurnEnd = convo.findIndex((m, i) => i > 0 && m.role === "user");
  const firstTurn = convo.slice(0, firstTurnEnd);

  expect(estimateChatTokens("", firstTurn)).toBeGreaterThan(BUDGET);

  // Uncapped (the old contract) every message in that turn is pinned.
  const uncapped = protectedTurnMessageIds(convo, []);
  for (const m of firstTurn) expect(uncapped.has(m.id)).toBe(true);

  // Capped: the pin must fit its budget, and the original intent survives.
  const capped = protectedTurnMessageIds(convo, [], PIN_BUDGET);
  const pinned = convo.filter((m) => capped.has(m.id));
  expect(estimateChatTokens("", pinned)).toBeLessThanOrEqual(PIN_BUDGET);
  expect(capped.has(convo[0].id)).toBe(true);
});

test("defect 1 fixed: Layer 1 can now reclaim the oversized first turn", () => {
  const convo = buildDiaperConversation();
  const cfg = { keepToolResults: 4, unrecoverableTools: [] as string[] };

  const before = renderView(convo, emptySidecar(), cfg);
  expect(estimateChatTokens("", before.messages)).toBeGreaterThan(HARD_LIMIT);

  const after = renderView(convo, emptySidecar(), { ...cfg, pinBudgetTokens: PIN_BUDGET });
  expect(estimateChatTokens("", after.messages)).toBeLessThan(HARD_LIMIT);

  // The first user message — the original intent — is never elided.
  expect(after.messages[0].content).toContain("large absorption capacity");
  // The recent results the agent was being denied now survive verbatim.
  expect(contentOf(after.messages, "SEARCH_4")).toBe(contentOf(convo, "SEARCH_4"));
  expect(contentOf(after.messages, "FILE_LIST")).toBe(contentOf(convo, "FILE_LIST"));
});

test("defect 2: truncateChatTail is a no-op here — Layer 3 must cut inside a turn", () => {
  // Same shape, but the giant results sit INSIDE the recent keep-window, so
  // Layer 1 cannot touch them (this is the message-19 state of the run).
  seq = 0;
  const convo: ChatMessage[] = [user("do the research")];
  const scouts = assistantCalls([{ name: "agent_delegate" }, { name: "agent_delegate" }], "fanning out");
  convo.push(scouts.message, toolRes(scouts.callIds[0], 90_000, "BIG_A"), toolRes(scouts.callIds[1], 90_000, "BIG_B"));
  const more = assistantCalls([{ name: "agent_delegate" }], "again");
  convo.push(more.message, toolRes(more.callIds[0], 90_000, "BIG_C"));
  const last = assistantCalls([{ name: "web_search" }], "narrowing");
  convo.push(last.message, toolRes(last.callIds[0], 3_000, "SMALL_LAST"));

  expect(estimateChatTokens("", convo)).toBeGreaterThan(HARD_LIMIT);

  const { messages, collapsed } = collapseOldToolGroups(convo, {
    system: "",
    keepToolResults: 1,
    unrecoverableTools: [],
    pinBudgetTokens: PIN_BUDGET,
    targetTokens: TARGET,
  });

  expect(collapsed).toBeGreaterThan(0);
  expect(estimateChatTokens("", messages)).toBeLessThanOrEqual(TARGET);
  // The newest group is what the model needs NOW — it survives verbatim.
  expect(contentOf(messages, "SMALL_LAST")).toBe(contentOf(convo, "SMALL_LAST"));
});

test("collapsing never orphans a tool result or a tool_use block", () => {
  const convo = buildDiaperConversation();
  const { messages } = collapseOldToolGroups(convo, {
    system: "",
    keepToolResults: 1,
    unrecoverableTools: [],
    pinBudgetTokens: PIN_BUDGET,
    targetTokens: 20_000,
  });

  const callIds = new Set<string>();
  for (const m of messages) for (const tc of m.toolCalls ?? []) callIds.add(tc.id);
  const resultIds = new Set<string>();
  for (const m of messages) if (m.role === "tool" && m.toolCallId) resultIds.add(m.toolCallId);

  for (const rid of resultIds) expect(callIds.has(rid), `orphan tool result ${rid}`).toBe(true);
  for (const cid of callIds) expect(resultIds.has(cid), `tool_use ${cid} left without a result`).toBe(true);
  // A collapsed assistant message keeps a trace of what it called.
  expect(messages.some((m) => m.content?.includes("agent_delegate"))).toBe(true);
});

test("an unrecoverable tool's group is never collapsed", () => {
  const convo = buildDiaperConversation();
  const { messages } = collapseOldToolGroups(convo, {
    system: "",
    keepToolResults: 1,
    unrecoverableTools: ["skill_load"],
    pinBudgetTokens: PIN_BUDGET,
    targetTokens: 1_000,
  });
  expect(contentOf(messages, "SKILL")).toBe(contentOf(convo, "SKILL"));
});

test("the Layer 3 ladder brings the production transcript under the hard limit", () => {
  const convo = buildDiaperConversation();
  const result = applyHardLimitFallback(convo, {
    system: "",
    keepTailTurns: 4,
    keepToolResults: 4,
    unrecoverableTools: [],
    pinBudgetTokens: PIN_BUDGET,
    targetTokens: TARGET,
    hardLimitTokens: HARD_LIMIT,
  });

  expect(result.afterEst).toBeLessThan(HARD_LIMIT);
  expect(result.overBudget).toBe(false);
  expect(result.messages[0].content).toContain("large absorption capacity");
  // Force-clearing the live tail is the last resort — it must not be reached.
  expect(result.forceCleared).toBe(0);
  expect(contentOf(result.messages, "FILE_LIST")).toBe(contentOf(convo, "FILE_LIST"));
});
