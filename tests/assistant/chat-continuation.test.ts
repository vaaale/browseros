// A chat reply cut at the output budget is continued into the SAME message,
// with no marker in the chat; the continuation is recorded as a
// `reply_continued` run event (spec 056 US5-AS1, FR-011, FR-013, FR-014; design
// §3.7, §8 row 11).
//
//   npm run test:unit -- tests/assistant/chat-continuation.test.ts
//
// The chat's model turn ignored why a stream stopped: a reply cut at the budget
// (`finish_reason: "length"`) was persisted as a finished answer, mid-sentence.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "../agent/_model-stub";
import { runChatTurn, assistantMessages } from "./_chat-run";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(() => {
  env = useTestDataDir("chat-continuation");
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

test("one budget stop in the text: the reply streams on into the same message and reads as one", async () => {
  stub = await startModelStub([{ text: ["The answer ", "is "], stop: "length" }, { text: [" forty-two."] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 8 });
  const o = await runChatTurn("c-chat-continuation", "what is it?");

  expect(o.finished?.reason).toBe("completed");
  const replies = assistantMessages(o);
  expect(replies).toHaveLength(1);
  expect(replies[0].content).toBe("The answer is forty-two.");

  const deltas = o.events.filter((e) => e.type === "text_delta");
  expect(new Set(deltas.map((e) => e.messageId))).toEqual(new Set([replies[0].id]));
  expect(deltas.map((e) => e.delta).join("")).toBe(replies[0].content);

  const continued = o.events.filter((e) => e.type === "reply_continued");
  expect(continued).toEqual([expect.objectContaining({ messageId: replies[0].id, continuation: 1, of: 3, budget: 8 })]);
});

test("still unfinished after N continuations: the joined text is kept, then the error card says so", async () => {
  stub = await startModelStub((_req, i) => (i === 0 ? { text: ["Start"], stop: "length" } : { text: [" more"], stop: "length" }));
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 8 });
  const o = await runChatTurn("c-chat-continuation-exhausted", "go on");

  expect(o.finished?.reason).toBe("error");
  expect(stub.requests).toHaveLength(4); // the reply + 3 continuations
  const [kept, card] = assistantMessages(o);
  expect(kept.content).toBe("Start more more more");
  expect(card).toMatchObject({ error: true });
  expect(card.content).toMatch(/still unfinished after 3 continuations of 8 tokens/);
});
