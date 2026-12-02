// The block summarizer must size its requests to the provider's window.
//
// summarize.ts chunked a block by its own budget:
//
//   const CHARS_PER_TOKEN = 4; // same heuristic as estimate.ts
//   const OUTPUT_HEADROOM_TOKENS = 65_535;
//   function chunkCharBudget(assumedContextTokens: number) { … }
//   …
//   const charBudget = chunkCharBudget(config.assumedContextTokens);
//
// — the FALLBACK window (128K by default), never the provider's declared one
// nor its reply budget, and a private copy of the estimator's rule. With any
// model whose window is under ~60K tokens every chunk was too large: block
// formation failed on every run, and the conversation was never summarised.
// A single message larger than a chunk was also sent whole (chunkSpan kept it
// as its own chunk), the defect the memory fast loop had
// (memory-fast-loop-oversized-turn.test.ts).
//
// The stub counts tokens at the rate measured on a JSON-dense production
// prompt (2.73 chars/token) and refuses a request over the window, as
// llama.cpp does.
//
//   npm run test:unit -- tests/agent/compaction-summarizer-budget.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub, type StubRequest } from "./_model-stub";
import { formNewBlocks } from "../../src/lib/agent/compaction/summarize";
import { readSidecar } from "../../src/lib/agent/compaction/sidecar";
import { _resetCompactionConfigCache } from "../../src/lib/agent/compaction/config";
import { saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const WINDOW_TOKENS = 16_000;
const MEASURED_CHARS_PER_TOKEN = 2.73;

function promptTokens(req: StubRequest): number {
  const messages = (req.body.messages ?? []) as { content?: unknown }[];
  const chars = messages.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : JSON.stringify(m.content ?? "").length), 0);
  return Math.ceil(chars / MEASURED_CHARS_PER_TOKEN);
}

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
let refused: number[];
test.beforeEach(async () => {
  env = useTestDataDir("compaction-summarizer-budget");
  _resetCompactionConfigCache();
  refused = [];
  stub = await startModelStub((req) => {
    const tokens = promptTokens(req);
    if (tokens > WINDOW_TOKENS) {
      refused.push(tokens);
      return { raw: { status: 400, contentType: "application/json", body: JSON.stringify({ error: { code: 400, message: `request (${tokens} tokens) exceeds the available context size (${WINDOW_TOKENS} tokens), try increasing it` } }) } };
    }
    return { text: ["- **User intent & success criteria** — compare the drafts."] };
  });
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 2048, maxInputTokens: WINDOW_TOKENS });
});
test.afterEach(async () => {
  _resetCompactionConfigCache();
  await stub.close();
  await env.cleanup();
});

async function formBlocksOf(messages: ChatMessage[]): Promise<number> {
  await saveConversationMessages("c-summarizer-budget", "assistant", messages);
  await formNewBlocks("c-summarizer-budget", { manual: true });
  return Object.keys((await readSidecar("c-summarizer-budget"))?.blocks ?? {}).length;
}

test("a block larger than the provider's window is summarised in requests that fit it", async () => {
  // Twenty turns of dense JSON drafts, ~4.5K tokens each at the measured rate.
  const messages: ChatMessage[] = [];
  for (let i = 0; i < 20; i++) {
    messages.push({ id: `u${i}`, role: "user", content: `draft ${i}: ${JSON.stringify(Array.from({ length: 700 }, (_, k) => ({ k, v: `d${i}` })))}` });
    messages.push({ id: `a${i}`, role: "assistant", content: `noted draft ${i}` });
  }

  const blocks = await formBlocksOf(messages);

  expect(refused, "no summarizer request may exceed the window").toEqual([]);
  expect(blocks, "the conversation was summarised").toBeGreaterThan(0);
});

test("a single message larger than the window is cut for the summarizer, not sent whole", async () => {
  const messages: ChatMessage[] = [];
  for (let i = 0; i < 20; i++) {
    // Turns long enough that the live tail holds only the last few, so the
    // oversized message (turn 3) lands inside a block.
    const content = i === 3 ? `HEAD ${"x".repeat(200_000)} TAIL` : `question ${i}: ${"which draft reads better? ".repeat(50)}`;
    messages.push({ id: `u${i}`, role: "user", content });
    messages.push({ id: `a${i}`, role: "assistant", content: `answer ${i}` });
  }

  const blocks = await formBlocksOf(messages);

  expect(refused).toEqual([]);
  expect(blocks).toBeGreaterThan(0);
  const prompts = stub.requests.map((r) => JSON.stringify(r.body.messages));
  expect(prompts.some((p) => p.includes("HEAD") && p.includes("characters elided"))).toBe(true);
});
