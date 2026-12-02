// The token-counting call (022 Amendment A, FR-021 / FR-023 / FR-025).
//
// A count is only worth something if it counts THE request the model call
// sends: the same model, the same messages converted the same way (attachments
// and tool traffic included), the same tools. So the contract is asserted
// against the model call's own body, not against a hand-written expectation.
//
//   npm run test:unit -- tests/agent/model-call-count.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "./_model-stub";
import { countRequestTokens, CountingUnsupportedError } from "../../src/lib/agent/model-call/count";
import { callModel, ModelCallError } from "../../src/lib/agent/model-call";
import { getProviderConfig } from "../../src/lib/agent/provider";
import type { ChatMessage } from "../../src/lib/assistant/messages";
import type { ToolDeclaration } from "../../src/lib/assistant/tools";

const PNG_1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const MESSAGES: ChatMessage[] = [
  { id: "u1", role: "user", content: "Look at this frame.", attachments: [{ type: "image", mimeType: "image/png", data: PNG_1x1 }] },
  { id: "a1", role: "assistant", content: "Reading the log.", toolCalls: [{ id: "c1", type: "function", function: { name: "file_read", arguments: '{"path":"/log.json"}' } }] },
  { id: "t1", role: "tool", toolCallId: "c1", content: '{"events":[{"seq":1}]}' },
  { id: "u2", role: "user", content: "And?" },
];
const TOOLS: ToolDeclaration[] = [{ name: "file_read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];
const SYSTEM = "You are a fixture.";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
let countReply: Parameters<typeof startModelStub>[1]["count"];
test.beforeEach(async () => {
  env = useTestDataDir("model-call-count");
  countReply = () => ({ tokens: 4242 });
  stub = await startModelStub([{ text: ["ok"] }], { count: (req, i) => countReply!(req, i) });
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

test("an OpenAI-family provider counts at /responses/input_tokens the request a Responses call sends", async () => {
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, model: "Qwen3.8-27B" });

  const tokens = await countRequestTokens(await getProviderConfig(), { system: SYSTEM, messages: MESSAGES, tools: TOOLS });
  await callModel({ system: SYSTEM, messages: MESSAGES, tools: TOOLS, api: "responses" });

  expect(tokens).toBe(4242);
  expect(stub.countRequests).toHaveLength(1);
  const counted = stub.countRequests[0];
  const sent = stub.requests.at(-1)!.body;
  expect(counted.path).toMatch(/\/v1\/responses\/input_tokens$/);
  expect(counted.body.model, "the configured model is named (FR-025)").toBe("Qwen3.8-27B");
  expect(counted.body.instructions).toBe(sent.instructions);
  expect(counted.body.input, "messages converted exactly as the call converts them").toEqual(sent.input);
  expect(counted.body.tools).toEqual(sent.tools);
});

test("an Anthropic provider counts at /messages/count_tokens the request a Messages call sends", async () => {
  writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, model: "claude-opus-5-5" });

  const tokens = await countRequestTokens(await getProviderConfig(), { system: SYSTEM, messages: MESSAGES, tools: TOOLS });
  await callModel({ system: SYSTEM, messages: MESSAGES, tools: TOOLS });

  expect(tokens).toBe(4242);
  const counted = stub.countRequests[0];
  const sent = stub.requests.at(-1)!.body;
  expect(counted.path).toMatch(/\/v1\/messages\/count_tokens$/);
  expect(counted.body.model).toBe("claude-opus-5-5");
  expect(counted.body.messages).toEqual(sent.messages);
  expect(counted.body.tools).toEqual(sent.tools);
  expect(JSON.stringify(counted.body.system)).toContain(SYSTEM);
});

test("a 404 means the endpoint does not count — CountingUnsupportedError, not a failure", async () => {
  countReply = () => ({ raw: { status: 404, body: JSON.stringify({ error: { message: "Not Found" } }) } });
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase });

  await expect(countRequestTokens(await getProviderConfig(), { messages: MESSAGES })).rejects.toBeInstanceOf(CountingUnsupportedError);
});

for (const [label, reply] of [
  ["a 500", { raw: { status: 500, body: JSON.stringify({ error: { message: "the server fell over" } }) } }],
  ["an error body", { raw: { status: 400, body: JSON.stringify({ error: { message: "bad counting request" } }) } }],
] as const) {
  test(`${label} fails as a named count-failed error, naming the provider and the endpoint, without retrying`, async () => {
    countReply = () => reply;
    writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, model: "Qwen3.8-27B" });

    const err = await countRequestTokens(await getProviderConfig(), { messages: MESSAGES }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ModelCallError);
    expect((err as ModelCallError).kind).toBe("count-failed");
    expect((err as Error).message).toContain("Qwen3.8-27B");
    expect((err as Error).message).toContain("/responses/input_tokens");
    expect(stub.countRequests, "no retry").toHaveLength(1);
  });
}

test("an unreachable endpoint fails as count-failed with the connection error as its cause", async () => {
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1" });

  const err = await countRequestTokens(await getProviderConfig(), { messages: MESSAGES }).catch((e: unknown) => e);

  expect((err as ModelCallError).kind).toBe("count-failed");
  expect((err as Error).message).toMatch(/could not be counted/);
});
