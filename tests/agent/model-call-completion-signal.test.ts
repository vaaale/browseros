// A stream that ends without the provider's completion signal fails the call;
// its partial text is never returned as the answer (spec 056 FR-004, SC-006;
// design §8 row 7).
//
//   npm run test:unit -- tests/agent/model-call-completion-signal.test.ts
//
// complete()'s streamed path read the deltas until the iterator ended and
// returned whatever had arrived:
//
//   for await (const chunk of stream) { … content += delta.content … }
//   return content || reasoning;
//
// so a stream cut by a dropped connection or a killed server came back as a
// short, plausible answer — and the compaction summarizer saved half a summary
// as a summary. Here the stub sends text and closes without the signal.
//
// Spec 066 changed what BOS DOES about that drop — a reply already under way is
// continued from where it stopped — but not this invariant: the partial text is
// never the answer. These provider cases pin the invariant at the end of that
// road, with continuation turned off for the provider (`maxContinuations: 0`),
// where the drop is still a named failure and still returns nothing.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub, type StubApi } from "./_model-stub";
import { complete } from "../../src/lib/agent/llm";
import { formNewBlocks } from "../../src/lib/agent/compaction/summarize";
import { readSidecar } from "../../src/lib/agent/compaction/sidecar";
import { saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const CUT =
  /A reply was produced but the stream ended before the provider signalled completion; continuing a cut-off reply is off for this provider/;
const HALF = { text: ["The user asked about ", "the weath"], noSignal: true };

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(async () => {
  env = useTestDataDir("model-call-completion-signal");
  stub = await startModelStub([HALF]);
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

for (const [provider, api] of [["anthropic", "anthropic-messages"], ["openai-compatible", "chat-completions"], ["openai-responses", "responses"]] as [string, StubApi][]) {
  test(`${provider}: complete() fails as cut off instead of returning the partial text`, async () => {
    writeProvider(env.dir, { provider, baseUrl: api === "anthropic-messages" ? stub.anthropicBase : stub.openaiBase, maxTokens: 4096, maxContinuations: 0 });
    await expect(complete({ prompt: "summarize" })).rejects.toThrow(CUT);
  });
}

test("the compaction summarizer saves no block from a cut-off summary", async () => {
  // A small window, and turns long enough that the live tail cannot hold
  // them all — but one the summarizer's own request fits (system prompt +
  // reply), as the summarizer now sizes to the provider's window.
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 2048, maxInputTokens: 16_000 });
  // Twenty turns: the first is pinned, the live tail takes the last few, and
  // the middle forms blocks of five (the compaction defaults).
  const messages: ChatMessage[] = [];
  for (let i = 0; i < 20; i++) {
    messages.push({ id: `u${i}`, role: "user", content: `question ${i} about the weather: ${"is it going to rain? ".repeat(60)}` });
    messages.push({ id: `a${i}`, role: "assistant", content: `answer ${i}: it is sunny` });
  }
  await saveConversationMessages("c-cut-summary", "assistant", messages);

  await formNewBlocks("c-cut-summary", { manual: true });

  expect(stub.requests.length, "the summarizer must have asked the model").toBeGreaterThan(0);
  const sidecar = await readSidecar("c-cut-summary");
  expect(Object.values(sidecar?.blocks ?? {}).map((b) => b.summary)).toEqual([]);
});
