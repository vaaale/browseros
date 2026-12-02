// An answer that is only reasoning is a named failure; the reasoning is never
// returned as the answer (spec 056 FR-010; design §8 row 9).
//
//   npm run test:unit -- tests/agent/model-call-reasoning-only.test.ts
//
// complete() and the Chat Completions tool loop fell back to the model's
// reasoning when its answer was empty:
//
//   return content || reasoning;                                        // complete()
//   return { text: messageText({ content, reasoning_content: reasoning }).trim(), … }; // openaiToolLoop
//
// so a title could be a fragment of the model's thinking, and a chat turn that
// produced nothing but thinking finished as a "completed" empty reply.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "./_model-stub";
import { complete, runToolLoop } from "../../src/lib/agent/llm";
import { runChatTurn, assistantMessages } from "../assistant/_chat-run";

const REASONING_ONLY = /the model produced reasoning but no answer/;
const THINKING = { reasoning: ["Let me think about ", "the title."] };

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(() => {
  env = useTestDataDir("model-call-reasoning-only");
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

for (const provider of ["openai-compatible", "anthropic"] as const) {
  const base = (s: ModelStub) => (provider === "anthropic" ? s.anthropicBase : s.openaiBase);

  test(`${provider}: complete() fails naming it, instead of returning the reasoning`, async () => {
    stub = await startModelStub([THINKING]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 4096 });
    await expect(complete({ prompt: "title this" })).rejects.toThrow(REASONING_ONLY);
  });

  test(`${provider}: a tool loop whose final step is only reasoning fails naming it`, async () => {
    stub = await startModelStub([{ toolCalls: [{ name: "lookup", arguments: "{}" }] }, THINKING]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 4096 });
    await expect(
      runToolLoop({ system: "s", prompt: "p", tools: { lookup: { parameters: { type: "object" }, execute: async () => "ok" } } }),
    ).rejects.toThrow(REASONING_ONLY);
  });

  test(`${provider}: a chat turn ends with the error card, keeping the reasoning the user watched`, async () => {
    stub = await startModelStub([THINKING]);
    writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 4096 });
    const o = await runChatTurn(`c-reasoning-only-${provider}`, "hi");
    expect(o.finished?.reason).toBe("error");
    const [kept, card] = assistantMessages(o);
    expect(kept).toMatchObject({ reasoning: "Let me think about the title." });
    expect(card).toMatchObject({ error: true });
    expect(card.content).toMatch(REASONING_ONLY);
  });
}

test("a step with tool calls and no text is not a failure", async () => {
  stub = await startModelStub([{ reasoning: ["I should look it up"], toolCalls: [{ name: "lookup", arguments: "{}" }] }, { text: ["Found it."] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase });
  const result = await runToolLoop({ system: "s", prompt: "p", tools: { lookup: { parameters: { type: "object" }, execute: async () => "ok" } } });
  expect(result.text).toBe("Found it.");
});
