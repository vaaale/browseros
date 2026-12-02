// Reproduction: one `skill_load` at the start of an agentic run made the whole
// run uncompactable, with the configuration BOS actually ships.
//
//   npm run test:unit -- tests/agent/compaction-unrecoverable-group.test.ts
//
// Local BOS, 2026-11-05, conversation c-mw39frz3bubn, on every turn:
//
//   fallback.applied {"est":417159,"afterEst":417164,"budget":317373,
//                     "messagesBefore":43,"messagesAfter":41,
//                     "collapsedGroups":2,"forceCleared":2,"overBudget":true}
//
// Its first turn opened with `skill_load`, then fanned out to four
// `agent_delegate` scouts whose results came to ~350K of the 417K tokens.
// COMPACTION_DEFAULTS.unrecoverableTools is ["skill_load"], and
// protectedTurnMessageIds protected EVERY message of a turn that called one:
//
//     if (hasUnrecoverableCall) {
//       for (const m of turnMsgs) protectedIds.add(m.id);
//
// An agentic run is one turn, so the skill's few thousand tokens made the
// scouts' 350K untouchable by every layer — Layer 1 never cleared them, Layer
// 3's collapse and force-clear skipped them, and the turn-cap that fixed
// c-muh7p5rvhbsf (compaction-oversized-turn.test.ts) never ran, because the
// unrecoverable branch `continue`s past it. That test passes
// `unrecoverableTools: []`, which is how the shipped default escaped it.
//
// The contract: what `unrecoverableTools` keeps is the CALL — the tool group
// that ran it — not the turn it happened in.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { compactChatMessages } from "@/lib/agent/compaction/v2";
import { _resetCompactionConfigCache, COMPACTION_DEFAULTS } from "@/lib/agent/compaction/config";
import { estimateChatTokens } from "@/lib/agent/compaction/estimate";
import { protectedTurnMessageIds } from "@/lib/agent/compaction/turns";
import type { ChatMessage } from "@/lib/assistant/messages";
import { useTestDataDir } from "../services/_test-env";

// The production budget: 350,000-token window less 32,627 of output headroom.
const WINDOW = 350_000;
const OUTPUT = 32_627;
const BUDGET = WINDOW - OUTPUT; // 317,373

let seq = 0;
const nextId = (p: string) => `${p}_${++seq}`;
const sized = (tokens: number) => "x".repeat(tokens * 4);

function user(text: string): ChatMessage {
  return { id: nextId("user"), role: "user", content: text };
}

/** One assistant tool-call message and a result per call, each result sized. */
function group(calls: { name: string; resultTokens: number; marker: string }[], text = ""): ChatMessage[] {
  const ids = calls.map(() => nextId("call"));
  const assistant: ChatMessage = {
    id: nextId("asst"),
    role: "assistant",
    content: text,
    toolCalls: calls.map((c, i) => ({ id: ids[i], type: "function" as const, function: { name: c.name, arguments: "{}" } })),
  };
  return [
    assistant,
    ...calls.map((c, i): ChatMessage => ({ id: nextId("tool"), role: "tool", toolCallId: ids[i], content: `${c.marker}:${sized(c.resultTokens)}` })),
  ];
}

/** c-mw39frz3bubn's shape: a skill-led fan-out turn, then a short follow-up. */
function buildScoutRun(): ChatMessage[] {
  seq = 0;
  return [
    user("Research these four topics and write me a guide."),
    ...group([{ name: "skill_load", resultTokens: 700, marker: "SKILL" }, { name: "memory_recall", resultTokens: 900, marker: "RECALL" }]),
    ...group([{ name: "skill_read_file", resultTokens: 4_000, marker: "REFERENCE" }, { name: "skill_read_file", resultTokens: 5_900, marker: "REFERENCE2" }]),
    ...group([{ name: "file_read", resultTokens: 9_000, marker: "NOTES" }]),
    ...group([{ name: "agent_delegate", resultTokens: 129_000, marker: "SCOUT_1" }], "Dispatching the first scout."),
    ...group([{ name: "agent_delegate", resultTokens: 87_000, marker: "SCOUT_2" }]),
    ...group([{ name: "agent_delegate", resultTokens: 67_000, marker: "SCOUT_3" }]),
    ...group([{ name: "agent_delegate", resultTokens: 67_000, marker: "SCOUT_4" }]),
    ...group([{ name: "file_read", resultTokens: 7_000, marker: "DRAFT_A" }, { name: "file_read", resultTokens: 7_600, marker: "DRAFT_B" }]),
    { id: nextId("asst"), role: "assistant", content: "The guide is written." },
    user("Fold the scouts' findings into the skill."),
    ...group([{ name: "file_read", resultTokens: 8_900, marker: "GUIDE" }]),
    ...group([{ name: "skill_write_file", resultTokens: 15, marker: "WROTE_1" }]),
    ...group([{ name: "skill_write_file", resultTokens: 15, marker: "WROTE_2" }]),
  ];
}

const contentOf = (ms: ChatMessage[], marker: string) => ms.find((m) => m.content?.startsWith(`${marker}:`))?.content;

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("compaction-unrecoverable-group");
  _resetCompactionConfigCache();
});
test.afterEach(async () => {
  _resetCompactionConfigCache();
  await env.cleanup();
});

test("the shipped default still names skill_load — this test runs against it", () => {
  expect(COMPACTION_DEFAULTS.unrecoverableTools).toContain("skill_load");
});

test("a skill-led agentic run compacts under the hard limit, with the default config", async () => {
  const messages = buildScoutRun();
  expect(estimateChatTokens("system", messages)).toBeGreaterThan(BUDGET);

  const out = await compactChatMessages("c-scout-run", "system", messages, OUTPUT, WINDOW);

  expect(estimateChatTokens("system", out)).toBeLessThan(Math.floor(BUDGET * COMPACTION_DEFAULTS.hardLimit));
  // What unrecoverableTools promises: the skill's own body survives verbatim.
  expect(contentOf(out, "SKILL")).toBe(`SKILL:${sized(700)}`);
  // And the live working set the agent just asked for is still there.
  expect(contentOf(out, "WROTE_2")).toBe(`WROTE_2:${sized(15)}`);
});

test("only the group that called the unrecoverable tool is protected, not its whole turn", () => {
  const messages = buildScoutRun();
  const protectedIds = protectedTurnMessageIds(messages, ["skill_load"]);
  const idOf = (marker: string) => messages.find((m) => m.content?.startsWith(`${marker}:`))!.id;

  expect(protectedIds.has(idOf("SKILL"))).toBe(true);
  expect(protectedIds.has(idOf("RECALL")), "a sibling call in the same group stays with it").toBe(true);
  // With no pin cap given, the first turn is still pinned whole — that is the
  // other rule, and it is unchanged. In a LATER turn the skill protects only its group:
  const later = [user("first"), { id: "a0", role: "assistant", content: "ok" } as ChatMessage, ...buildScoutRun()];
  const laterIds = protectedTurnMessageIds(later, ["skill_load"]);
  const laterId = (marker: string) => later.find((m) => m.content?.startsWith(`${marker}:`))!.id;
  expect(laterIds.has(laterId("SKILL"))).toBe(true);
  expect(laterIds.has(laterId("SCOUT_1"))).toBe(false);
  expect(laterIds.has(laterId("NOTES"))).toBe(false);
});
