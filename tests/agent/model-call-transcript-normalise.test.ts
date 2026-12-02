// Consecutive assistant messages reach every provider API as ONE assistant
// turn (spec 056 FR-003; design §3.1 step 4, ADR-4, §8 row 18).
//
//   npm run test:unit -- tests/agent/model-call-transcript-normalise.test.ts
//
// A failed chat turn now keeps the text the user watched AND the error card, so
// a transcript can hold `assistant(partial), assistant(error)` back to back.
// Local chat templates refuse non-alternating roles — behind Chat Completions
// and behind llama.cpp's `/v1/messages` alike — and each converter pushed
// every assistant message separately. The one core joins such a pair once,
// before any conversion; the persisted transcript keeps both messages.
//
// CONTRACT CHANGE (2026-10-21). The pair used to reach the model joined —
// "Hello wor\n\nThe reply was cut off." — so the model read the error card as
// its own words. The card is the UI's and is no longer in the model's view
// (tests/assistant/error-card-not-model-input.test.ts); the partial text still
// is. The join itself stays, for any other assistant pair, and the core now
// joins two user turns the same way.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "./_model-stub";
import { saveConversationMessages } from "../../src/lib/assistant/conversation-store";
import { runChatTurn, fixtureAgent } from "../assistant/_chat-run";
import type { ChatMessage } from "../../src/lib/assistant/messages";

const HISTORY: ChatMessage[] = [
  { id: "u1", role: "user", content: "say hello" },
  { id: "a1", role: "assistant", content: "Hello wor" },
  { id: "a2", role: "assistant", content: "The reply was cut off.", error: true },
];

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(async () => {
  env = useTestDataDir("model-call-transcript-normalise");
  stub = await startModelStub([{ text: ["Hello world."] }]);
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

type Sent = { role: string; content: unknown };
const text = (c: unknown): string =>
  typeof c === "string" ? c : (c as { type: string; text?: string }[]).filter((b) => b.type === "text").map((b) => b.text).join("");

for (const provider of ["openai-compatible", "anthropic"] as const) {
  test(`${provider}: a partial reply followed by its error card is sent as the partial reply alone`, async () => {
    writeProvider(env.dir, { provider, baseUrl: provider === "anthropic" ? stub.anthropicBase : stub.openaiBase, maxTokens: 4096 });
    const agent = await fixtureAgent();
    await saveConversationMessages(`c-normalise-${provider}`, agent, HISTORY);
    await runChatTurn(`c-normalise-${provider}`, "try again", agent);

    const sent = (stub.requests[0].body.messages as Sent[]).filter((m) => m.role !== "system");
    expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(text(sent[1].content)).toBe("Hello wor");
  });

  test(`${provider}: two assistant messages in a row are still sent as one assistant turn`, async () => {
    writeProvider(env.dir, { provider, baseUrl: provider === "anthropic" ? stub.anthropicBase : stub.openaiBase, maxTokens: 4096 });
    const agent = await fixtureAgent();
    await saveConversationMessages(`c-normalise-pair-${provider}`, agent, [
      { id: "u1", role: "user", content: "say hello" },
      { id: "a1", role: "assistant", content: "Hello" },
      { id: "a2", role: "assistant", content: "world." },
    ]);
    await runChatTurn(`c-normalise-pair-${provider}`, "again", agent);

    const sent = (stub.requests[0].body.messages as Sent[]).filter((m) => m.role !== "system");
    expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(text(sent[1].content)).toBe("Hello\n\nworld.");
  });
}

test("an assistant message with tool calls is never joined", async () => {
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096 });
  const agent = await fixtureAgent();
  await saveConversationMessages("c-normalise-tools", agent, [
    { id: "u1", role: "user", content: "look it up" },
    { id: "a1", role: "assistant", content: "Looking.", toolCalls: [{ id: "t1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
    { id: "r1", role: "tool", content: "sunny", toolCallId: "t1" },
    { id: "a2", role: "assistant", content: "It is sunny." },
  ]);
  await runChatTurn("c-normalise-tools", "thanks", agent);
  const roles = (stub.requests[0].body.messages as Sent[]).map((m) => m.role);
  expect(roles).toEqual(["system", "user", "assistant", "tool", "assistant", "user"]);
});
