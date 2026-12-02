// One quirk path for every caller (spec 056 US4, FR-003, FR-009; design §8 row 6).
//
//   npm run test:unit -- tests/agent/model-call-provider-quirks.test.ts
//
// (a) A local server can fail a streaming request with HTTP 200 and a JSON
//     error body served as text/event-stream. model-turn.ts's `errorAwareFetch`
//     turned that into the server's own error — but only on its OpenAI client;
//     the Anthropic turn, complete(), runToolLoop() and UI Preview had no guard,
//     so the same failure came back as an empty answer.
// (b) A server that ignores `"stream": true` answers with one JSON body. With
//     no completion signal the call must fail, and say why: "this server
//     answered without streaming; BOS requires a provider that streams" — on
//     every caller, the provider test included.
//
// The Chat Completions and Responses chat turns already handled (a) through
// model-turn.ts's guard, and Responses' complete() surfaces it too; those cases
// pass today and stay as guards for the move onto the one core.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, jsonErrorUnderSse, plainJsonBody, type ModelStub, type StubApi } from "./_model-stub";
import { complete } from "../../src/lib/agent/llm";
import { generateA2UI } from "../../src/lib/a2ui/service";
import { POST as providerTest } from "../../src/app/api/agent/provider/test/route";
import { runChatTurn, assistantMessages } from "../assistant/_chat-run";

const SERVER_ERROR = "context length exceeded (stub)";
const NOT_STREAMED = /this server answered without streaming; BOS requires a provider that streams/;

const PROVIDERS: { provider: string; api: StubApi }[] = [
  { provider: "anthropic", api: "anthropic-messages" },
  { provider: "openai-compatible", api: "chat-completions" },
  { provider: "openai-responses", api: "responses" },
];

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(() => {
  env = useTestDataDir("model-call-provider-quirks");
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

for (const { provider, api } of PROVIDERS) {
  const base = (s: ModelStub) => (api === "anthropic-messages" ? s.anthropicBase : s.openaiBase);

  test.describe(`${provider}: HTTP 200 + a JSON error under text/event-stream`, () => {
    test.beforeEach(async () => {
      stub = await startModelStub([jsonErrorUnderSse(SERVER_ERROR)]);
      writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 4096 });
    });

    test("complete() fails with the server's own message", async () => {
      await expect(complete({ prompt: "hi" })).rejects.toThrow(SERVER_ERROR);
    });

    test("UI Preview generation fails with the server's own message", async () => {
      await expect(generateA2UI({ description: "a greeting", signal: new AbortController().signal })).rejects.toThrow(SERVER_ERROR);
    });

    test("a chat turn ends with the error card carrying the server's message", async () => {
      const o = await runChatTurn(`c-quirk-json-error-${provider}`, "hi");
      expect(o.finished?.reason).toBe("error");
      expect(assistantMessages(o).at(-1)).toMatchObject({ error: true });
      expect(assistantMessages(o).at(-1)?.content).toContain(SERVER_ERROR);
    });
  });

  test.describe(`${provider}: a single JSON body answering a streaming request`, () => {
    test.beforeEach(async () => {
      stub = await startModelStub([plainJsonBody(api)]);
      writeProvider(env.dir, { provider, baseUrl: base(stub), maxTokens: 4096 });
    });

    test("complete() fails naming it", async () => {
      await expect(complete({ prompt: "hi" })).rejects.toThrow(NOT_STREAMED);
    });

    test("the provider test reports it", async () => {
      const body = (await (await providerTest()).json()) as { ok: boolean; error?: string };
      expect(body.ok).toBe(false);
      expect(body.error).toMatch(NOT_STREAMED);
    });

    test("a chat turn ends with the error card naming it", async () => {
      const o = await runChatTurn(`c-quirk-plain-json-${provider}`, "hi");
      expect(o.finished?.reason).toBe("error");
      expect(assistantMessages(o).at(-1)?.content).toMatch(NOT_STREAMED);
    });
  });
}
