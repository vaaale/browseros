// Background prompts — a memory review, a block summary — sized by the
// provider's count (022 Amendment A, FR-026).
//
// Without a count, a background prompt is packed to half its budget: the
// estimate (4 chars/token) runs ~1.8x low on JSON, and a prompt too large can
// never be sent. With a count the margin is a waste — the slice's own ratio is
// measured — and each built prompt is counted before it is sent; one that does
// not fit is split.
//
//   npm run test:unit -- tests/agent/background-prompt-counted.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, countAtDensity, type ModelStub, type CountStubReply, type StubRequest } from "./_model-stub";
import { runFastLoop } from "../../src/lib/agent/memory/fast-loop";
import { getWatermarkEntry, invalidateWatermarkCache } from "../../src/lib/agent/memory/watermarks";
import { formNewBlocks } from "../../src/lib/agent/compaction/summarize";
import { readSidecar } from "../../src/lib/agent/compaction/sidecar";
import { _resetCompactionConfigCache } from "../../src/lib/agent/compaction/config";
import { _resetCountingStateForTests } from "../../src/lib/agent/compaction/measure";
import { saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import type { ChatMessage } from "../../src/lib/assistant/messages";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const WINDOW = 40_000;
const AGENT = "assistant";

/** One user turn in which the assistant reads `parts` long prose results. */
function readingTurn(parts: number, tag: (i: number) => string): ChatMessage[] {
  const messages: ChatMessage[] = [{ id: "u0", role: "user", content: "Read the manuscript and summarise it." }];
  for (let i = 0; i < parts; i++) {
    messages.push({ id: `a${i}`, role: "assistant", content: "", toolCalls: [{ id: `c${i}`, type: "function", function: { name: "file_read", arguments: `{"path":"/ms/${i}.md"}` } }] });
    messages.push({ id: `t${i}`, role: "tool", toolCallId: `c${i}`, content: `${tag(i)} ${"The rain in the valley fell all night and the river rose. ".repeat(450)}` });
  }
  messages.push({ id: "done", role: "assistant", content: "Done reading." });
  return messages;
}

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
let count: (req: StubRequest, i: number) => CountStubReply;
test.beforeEach(async () => {
  env = useTestDataDir("background-prompt-counted");
  invalidateWatermarkCache();
  _resetCompactionConfigCache();
  _resetCountingStateForTests();
  count = countAtDensity(4);
  stub = await startModelStub([{ text: ["Nothing to save."] }], { count: (req, i) => count(req, i) });
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096, maxInputTokens: WINDOW });
});
test.afterEach(async () => {
  invalidateWatermarkCache();
  _resetCompactionConfigCache();
  _resetCountingStateForTests();
  await stub.close();
  await env.cleanup();
});

function setCounting(mode: "auto" | "off"): void {
  const file = join(env.dir, "provider.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), tokenCounting: mode }));
}

test("a counted provider's review chunks are not packed to half: fewer requests for the same slice", async () => {
  const tag = (i: number) => `part:${i};`;
  await saveConversationMessages("c-off", AGENT, readingTurn(12, tag));
  await saveConversationMessages("c-counted", AGENT, readingTurn(12, tag));

  setCounting("off");
  await runFastLoop({ onlyConversationId: "c-off", waiveIdle: true });
  const offRequests = stub.requests.length;
  setCounting("auto");
  await runFastLoop({ onlyConversationId: "c-counted", waiveIdle: true });
  const countedRequests = stub.requests.length - offRequests;

  expect(stub.countRequests.length, "the slice was counted").toBeGreaterThan(0);
  expect(countedRequests, `counted ${countedRequests} vs estimated ${offRequests}`).toBeLessThan(offRequests);
  expect((await getWatermarkEntry(AGENT, "c-counted"))?.messageId).toBe("done");
});

test("a review prompt the count finds over the window is split, and every part is still reviewed", async () => {
  // Count index 0 is the slice; index 1 is the first built prompt's verify.
  count = (req, i) => (i === 1 ? { tokens: WINDOW * 2 } : countAtDensity(4)(req, i));
  const tag = (i: number) => `part:${i};`;
  await saveConversationMessages("c-split", AGENT, readingTurn(12, tag));

  const summary = await runFastLoop({ onlyConversationId: "c-split", waiveIdle: true });

  expect(summary.errors).toEqual([]);
  expect(stub.countRequests.length, "the slice, the refused prompt, then each half's prompt").toBeGreaterThanOrEqual(4);
  const prompts = stub.requests.map((r) => JSON.stringify(r.body.messages));
  for (let i = 0; i < 12; i++) expect(prompts.filter((p) => p.includes(tag(i))).length, `part ${i} reviewed once`).toBe(1);
  expect((await getWatermarkEntry(AGENT, "c-split"))?.messageId).toBe("done");
});

test("a summarizer chunk the count finds over the window is split, and the block still forms", async () => {
  count = (req, i) => (i === 1 ? { tokens: WINDOW * 2 } : countAtDensity(4)(req, i));
  const messages: ChatMessage[] = [];
  for (let i = 0; i < 20; i++) {
    // ~20K characters a turn: a block of five is large enough to be counted
    // (a block that fits even at twice its estimate is not — FR-028).
    messages.push({ id: `u${i}`, role: "user", content: `draft ${i}: ${"which draft reads better, the first or the second? ".repeat(400)}` });
    messages.push({ id: `a${i}`, role: "assistant", content: `noted ${i}` });
  }
  await saveConversationMessages("c-summary", AGENT, messages);

  await formNewBlocks("c-summary", { manual: true });

  expect(stub.countRequests.length).toBeGreaterThan(1);
  expect(Object.keys((await readSidecar("c-summary"))?.blocks ?? {}).length).toBeGreaterThan(0);
});
