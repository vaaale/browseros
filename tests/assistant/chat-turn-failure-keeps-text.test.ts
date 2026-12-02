// A chat turn that fails keeps the text the user already watched, followed by
// the error card (spec 056 FR-004, US4; design §3.7, §8 row 8).
//
//   npm run test:unit -- tests/assistant/chat-turn-failure-keeps-text.test.ts
//
// agent-loop.ts saved the failure AS the turn's message, under the same id:
//
//   const errorMessage: ChatMessage = { id: messageId, role: "assistant", content: errorText, error: true };
//
// which replaced the streamed text in the client and the transcript — what the
// model had written was gone. Now the shown text is kept as a normal message
// and the error card follows it. Here the stub streams "Hello wor" and the
// connection drops.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "../agent/_model-stub";
import { runChatTurn, assistantMessages } from "./_chat-run";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(async () => {
  env = useTestDataDir("chat-turn-failure-keeps-text");
  stub = await startModelStub([{ text: ["Hello ", "wor"], drop: true }]);
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

for (const provider of ["openai-compatible", "anthropic"] as const) {
  test(`${provider}: the transcript keeps "Hello wor", then the error card`, async () => {
    writeProvider(env.dir, { provider, baseUrl: provider === "anthropic" ? stub.anthropicBase : stub.openaiBase, maxTokens: 4096 });
    const o = await runChatTurn(`c-keeps-text-${provider}`, "say hello");

    expect(o.finished?.reason).toBe("error");
    const [kept, card] = assistantMessages(o);
    expect(kept).toMatchObject({ role: "assistant", content: "Hello wor" });
    expect(kept.error).toBeUndefined();
    expect(card).toMatchObject({ role: "assistant", error: true });
    expect(card.content).toMatch(/cut off/);

    // The kept message finalises the live stream: same id as its text deltas,
    // and its `message` event comes before the error card's.
    const deltaIds = new Set(o.events.flatMap((e) => (e.type === "text_delta" ? [e.messageId] : [])));
    expect([...deltaIds]).toEqual([kept.id]);
    const messageEvents = o.events.flatMap((e) => (e.type === "message" && e.message.role === "assistant" ? [e.message.id] : []));
    expect(messageEvents).toEqual([kept.id, card.id]);
  });
}
