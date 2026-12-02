// REPRODUCTION: the error card is read back to the model as its own reply.
//
// A failed model turn ends with an error card — an assistant message carrying
// the provider's error text, `error: true` (agent-loop.ts, 056 FR-004):
//
//   const errorMessage = stamped({ role: "assistant", content: errorText, error: true });
//
// It is UI: the card the user reads, with Retry. But the model's view is every
// stored message (`contextMessages = messages.map(forModel)`), so when
// the user does not press Retry and just writes again, the next request tells
// the model that it said "context length exceeded (stub)".
//
// Leaving the card out must not leave two user turns side by side for a server
// that insists on alternating roles: some llama.cpp chat templates refuse it.
// The Anthropic converter already joins adjacent user turns; Chat Completions
// did not — the card was what stood between them.
//
//   npm run test:unit -- tests/assistant/error-card-not-model-input.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, jsonErrorUnderSse, type ModelStub, type StubApi } from "../agent/_model-stub";
import { runChatTurn, fixtureAgent } from "./_chat-run";

const SERVER_ERROR = "context length exceeded (stub)";

const PROVIDERS: { provider: string; api: StubApi }[] = [
  { provider: "anthropic", api: "anthropic-messages" },
  { provider: "openai-compatible", api: "chat-completions" },
  { provider: "openai-responses", api: "responses" },
];

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(() => {
  env = useTestDataDir("error-card-model-input");
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

/** The messages (or Responses input items) the second request carried. */
function secondRequestTurns(s: ModelStub, api: StubApi): { role?: string; content?: unknown }[] {
  const body = s.requests[1]?.body ?? {};
  return ((api === "responses" ? body.input : body.messages) ?? []) as { role?: string; content?: unknown }[];
}

for (const { provider, api } of PROVIDERS) {
  test(`${provider}: after a failed turn, the next request does not carry the error card`, async () => {
    stub = await startModelStub([jsonErrorUnderSse(SERVER_ERROR), { text: ["yes"] }]);
    writeProvider(env.dir, { provider, baseUrl: api === "anthropic-messages" ? stub.anthropicBase : stub.openaiBase, maxTokens: 4096 });
    const agent = await fixtureAgent();

    const failed = await runChatTurn("c-error-card", "first question", agent);
    expect(failed.messages.some((m) => m.error && m.content?.includes(SERVER_ERROR)), "the card is stored, for the UI").toBe(true);

    await runChatTurn("c-error-card", "are you there?", agent);

    const sent = JSON.stringify(secondRequestTurns(stub, api));
    expect(sent).not.toContain(SERVER_ERROR);
    expect(sent).toContain("first question");
    expect(sent).toContain("are you there?");
  });
}

test("openai-compatible: the two user turns either side of a dropped card reach the server as ONE user message", async () => {
  stub = await startModelStub([jsonErrorUnderSse(SERVER_ERROR), { text: ["yes"] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096 });
  const agent = await fixtureAgent();
  await runChatTurn("c-alternation", "first question", agent);
  await runChatTurn("c-alternation", "are you there?", agent);

  const roles = secondRequestTurns(stub, "chat-completions").map((m) => m.role).filter((r) => r !== "system");
  for (let i = 1; i < roles.length; i++) {
    expect(roles[i] === "user" && roles[i - 1] === "user", `roles: ${roles.join(", ")}`).toBe(false);
  }
});
