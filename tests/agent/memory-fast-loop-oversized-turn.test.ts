// A memory review must fit the model's context, however large the turn.
//
// Reproduction (production, 2026-11-15, conversation c-mwhy5h08i7ag): one
// assistant turn polled `workflow_status` and two of its tool results were
// 6.3 MB and 3.4 MB. The fast loop failed every two minutes, for good:
//
//   400 request (3661512 tokens) exceeds the available context size (524288 tokens)
//
// Three defects in fast-loop.ts + conversation-chunking.ts:
//   1. chunkTurns() kept a turn over the budget as ONE chunk and "still
//      attempted" it — a request that can never fit, so the watermark never
//      moved and the next run sent it again.
//   2. The budget was its own copy of compaction's (4 chars/token, a fixed
//      65,535-token reply), not the one budget function.
//   3. 4 chars/token is not what a JSON-dense transcript costs: that failed
//      prompt was 9,995,222 characters for 3,661,512 tokens — 2.73 chars per
//      token. The stub below counts at that measured rate.
//
//   npm run test:unit -- tests/agent/memory-fast-loop-oversized-turn.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub, type StubRequest } from "./_model-stub";
import { runFastLoop } from "../../src/lib/agent/memory/fast-loop";
import { getWatermarkEntry, invalidateWatermarkCache } from "../../src/lib/agent/memory/watermarks";
import { saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const CONV = "c-fast-loop-oversized-turn";
const AGENT = "assistant";
const WINDOW_TOKENS = 40_000;
/** Measured on the failed production prompt (see the header). */
const MEASURED_CHARS_PER_TOKEN = 2.73;

/** Tokens the way the production server counted them: every character of the
 *  prompt the review sent, at the measured rate. */
function promptTokens(req: StubRequest): number {
  const messages = (req.body.messages ?? []) as { content?: unknown }[];
  const chars = messages.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : JSON.stringify(m.content ?? "").length), 0);
  return Math.ceil(chars / MEASURED_CHARS_PER_TOKEN);
}

/** A status reply shaped like the production one: dense JSON events. */
function statusReply(events: number, tag: string): string {
  const log = Array.from({ length: events }, (_, i) => ({ type: "agent.reasoning", runId: "run-mwi1blwg-qi8c3n", stepId: "execute", text: ` w${i}`, seq: i + 1 }));
  return JSON.stringify({ tag, running: true, events: log });
}

/** One user turn: the user asks, then the assistant polls `polls` times. */
function pollingTurn(results: string[]): ChatMessage[] {
  const messages: ChatMessage[] = [{ id: "u0", role: "user", content: "Run the film workflow and tell me when it is done." }];
  results.forEach((result, i) => {
    messages.push({ id: `a${i}`, role: "assistant", content: `Checking (${i}).`, toolCalls: [{ id: `call${i}`, type: "function", function: { name: "workflow_status", arguments: '{"workflowId":"film"}' } }] });
    messages.push({ id: `t${i}`, role: "tool", toolCallId: `call${i}`, content: result });
  });
  messages.push({ id: "done", role: "assistant", content: "The workflow finished." });
  return messages;
}

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
let refused: number[];
test.beforeEach(async () => {
  env = useTestDataDir("memory-fast-loop-oversized-turn");
  invalidateWatermarkCache();
  refused = [];
  stub = await startModelStub((req) => {
    const tokens = promptTokens(req);
    if (tokens > WINDOW_TOKENS) {
      refused.push(tokens);
      return {
        raw: {
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: 400, type: "exceed_context_size_error", message: `request (${tokens} tokens) exceeds the available context size (${WINDOW_TOKENS} tokens), try increasing it` } }),
        },
      };
    }
    return { text: ["Nothing to save."] };
  });
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096, maxInputTokens: WINDOW_TOKENS });
});
test.afterEach(async () => {
  invalidateWatermarkCache();
  await stub.close();
  await env.cleanup();
});

test("a turn holding a tool result larger than the window is reviewed, and the watermark reaches its end", async () => {
  const huge = statusReply(20_000, "HUGE-HEAD"); // ~1.4M characters, ~500K tokens at the measured rate
  const messages = pollingTurn([statusReply(10, "small-0"), huge, statusReply(10, "small-2"), statusReply(10, "small-3")]);
  await saveConversationMessages(CONV, AGENT, messages);

  const summary = await runFastLoop({ onlyConversationId: CONV, waiveIdle: true });

  expect(refused, "no review request may exceed the window").toEqual([]);
  expect(summary.errors).toEqual([]);
  expect(summary.reviewed).toBe(1);
  expect((await getWatermarkEntry(AGENT, CONV))?.messageId, "the whole turn was reviewed").toBe("done");
  const prompts = stub.requests.map((r) => JSON.stringify(r.body.messages));
  expect(prompts.some((p) => p.includes("HUGE-HEAD")), "the reviewer still sees the start of the oversized result").toBe(true);
  expect(prompts.some((p) => p.includes("characters elided")), "and is told what it does not see").toBe(true);
});

test("a turn too large for one review, made of results that each fit, is split without eliding anything", async () => {
  const results = Array.from({ length: 12 }, (_, i) => statusReply(400, `part:${i};`)); // each ~28K chars, ~10K tokens
  await saveConversationMessages(CONV, AGENT, pollingTurn(results));

  const summary = await runFastLoop({ onlyConversationId: CONV, waiveIdle: true });

  expect(refused).toEqual([]);
  expect(summary.errors).toEqual([]);
  expect(stub.requests.length, "more than one review request").toBeGreaterThan(1);
  const prompts = stub.requests.map((r) => JSON.stringify(r.body.messages));
  expect(prompts.some((p) => p.includes("characters elided"))).toBe(false);
  for (let i = 0; i < results.length; i++) expect(prompts.filter((p) => p.includes(`part:${i};`)).length, `part ${i} is reviewed once`).toBe(1);
  expect((await getWatermarkEntry(AGENT, CONV))?.messageId).toBe("done");
});
