// The model stub speaks each provider API the way the real SDKs read it — so
// every spec-056 test that uses it fails, or passes, for the reason it states
// and never because the stub's wire format is off. Its single JSON bodies (what
// a server that ignores streaming sends, `plainJsonBody`) are checked as data.
//
//   npm run test:unit -- tests/agent/model-stub.test.ts

import { test, expect } from "@playwright/test";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { startModelStub, nonStreamedBody, type ModelStub } from "./_model-stub";

let stub: ModelStub;
test.afterEach(async () => stub?.close());

const REPLY = { reasoning: ["thinking it over"], text: ["Hel", "lo"], toolCalls: [{ name: "lookup", arguments: ['{"q":', '"x"}'] }] };

test("Anthropic Messages: streamed events carry the reply, and its single body has the same content", async () => {
  stub = await startModelStub([REPLY]);
  const client = new Anthropic({ apiKey: "k", baseURL: stub.anthropicBase });
  const stream = await client.messages.create({ model: "m", max_tokens: 50, messages: [{ role: "user", content: "hi" }], stream: true });
  let text = "", thinking = "", args = "", stop: string | null | undefined, stopped = false;
  for await (const ev of stream) {
    if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") text += ev.delta.text;
    if (ev.type === "content_block_delta" && ev.delta.type === "thinking_delta") thinking += ev.delta.thinking;
    if (ev.type === "content_block_delta" && ev.delta.type === "input_json_delta") args += ev.delta.partial_json;
    if (ev.type === "message_delta") stop = ev.delta.stop_reason;
    if (ev.type === "message_stop") stopped = true;
  }
  expect({ text, thinking, args, stop, stopped }).toEqual({ text: "Hello", thinking: "thinking it over", args: '{"q":"x"}', stop: "tool_use", stopped: true });

  const body = nonStreamedBody("anthropic-messages", REPLY) as { stop_reason: string; content: { type: string }[] };
  expect(body.stop_reason).toBe("tool_use");
  expect(body.content.map((b) => b.type)).toEqual(["thinking", "text", "tool_use"]);
  expect(stub.requests.map((r) => r.streamed)).toEqual([true]);
});

test("Chat Completions: streamed chunks carry the reply, and its single body has the same content", async () => {
  stub = await startModelStub([{ ...REPLY, usage: { input: 3, output: 4 } }]);
  const client = new OpenAI({ apiKey: "k", baseURL: stub.openaiBase });
  const stream = await client.chat.completions.create({ model: "m", messages: [{ role: "user", content: "hi" }], stream: true });
  let text = "", reasoning = "", args = "", finish: string | null | undefined, usage: unknown;
  for await (const chunk of stream) {
    const c = chunk.choices[0];
    const d = c?.delta as { content?: string; reasoning_content?: string; tool_calls?: { function?: { arguments?: string } }[] } | undefined;
    text += d?.content ?? "";
    reasoning += d?.reasoning_content ?? "";
    for (const tc of d?.tool_calls ?? []) args += tc.function?.arguments ?? "";
    if (c?.finish_reason) finish = c.finish_reason;
    if (chunk.usage) usage = chunk.usage;
  }
  expect({ text, reasoning, args, finish }).toEqual({ text: "Hello", reasoning: "thinking it over", args: '{"q":"x"}', finish: "tool_calls" });
  expect(usage).toMatchObject({ prompt_tokens: 3, completion_tokens: 4 });

  const body = nonStreamedBody("chat-completions", REPLY) as { choices: { message: { content: string }; finish_reason: string }[] };
  expect(body.choices[0].message.content).toBe("Hello");
  expect(body.choices[0].finish_reason).toBe("tool_calls");
});

test("Responses: streamed events carry the reply, a budget stop is incomplete, and its single body has the same content", async () => {
  stub = await startModelStub([{ text: ["Hel", "lo"], stop: "length" }]);
  const client = new OpenAI({ apiKey: "k", baseURL: stub.openaiBase });
  const stream = await client.responses.create({ model: "m", input: "hi", stream: true });
  let text = "", terminal: string | undefined, reason: unknown;
  for await (const ev of stream) {
    if (ev.type === "response.output_text.delta") text += ev.delta;
    if (ev.type === "response.completed" || ev.type === "response.incomplete") {
      terminal = ev.type;
      reason = ev.response.incomplete_details?.reason;
    }
  }
  expect({ text, terminal, reason }).toEqual({ text: "Hello", terminal: "response.incomplete", reason: "max_output_tokens" });

  const body = nonStreamedBody("responses", { text: ["Hello"] }) as { output: { type: string; content?: { text: string }[] }[] };
  expect(body.output.find((o) => o.type === "message")?.content?.[0].text).toBe("Hello");
});

test("a reply scripted without its completion signal ends without one", async () => {
  stub = await startModelStub([{ text: ["half"], noSignal: true }]);
  const client = new Anthropic({ apiKey: "k", baseURL: stub.anthropicBase });
  const stream = await client.messages.create({ model: "m", max_tokens: 50, messages: [{ role: "user", content: "hi" }], stream: true });
  const types: string[] = [];
  for await (const ev of stream) types.push(ev.type);
  expect(types).not.toContain("message_stop");
  expect(types).toContain("content_block_delta");
});

// ── /embeddings (065 T002) ──────────────────────────────────────────────────
// Not a generation API and not streamed: one JSON body per request, as the
// OpenAI embeddings endpoint answers it. The stub scripts it per request.

test("Embeddings: a scripted reply is the API's body — vectors in order, each with its index — and the request is recorded", async () => {
  stub = await startModelStub([], { embeddings: (req) => ({ vectors: (req.body.input as string[]).map((_, i) => [i, 0.5]) }) });
  const client = new OpenAI({ apiKey: "k", baseURL: stub.openaiBase, maxRetries: 0 });
  const res = await client.embeddings.create({ model: "e", input: ["a", "b"], encoding_format: "float" });
  expect(res.data.map((d) => [d.index, d.embedding])).toEqual([[0, [0, 0.5]], [1, [1, 0.5]]]);
  expect(stub.requests.map((r) => [r.api, r.path, r.streamed])).toEqual([["embeddings", "/v1/embeddings", false]]);
  expect(stub.requests[0].body).toMatchObject({ model: "e", input: ["a", "b"], encoding_format: "float" });
});

test("Embeddings: `index` can be scripted (or left out), a raw answer is sent as is, and the index passed is per embeddings request", async () => {
  const seen: number[] = [];
  stub = await startModelStub([], {
    embeddings: (_req, index) => {
      seen.push(index);
      if (index === 0) return { vectors: [[1], [2]], index: [1, 0] };
      if (index === 1) return { vectors: [[1]], index: false };
      return { raw: { status: 401, body: JSON.stringify({ error: { message: "stub: bad key" } }) } };
    },
  });
  const post = (input: string[]) =>
    fetch(`${stub.openaiBase}/embeddings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "e", input }) });
  expect(((await (await post(["a", "b"])).json()) as { data: { index: number }[] }).data.map((d) => d.index)).toEqual([1, 0]);
  expect(((await (await post(["a"])).json()) as { data: Record<string, unknown>[] }).data[0]).not.toHaveProperty("index");
  const refused = await post(["a"]);
  expect([refused.status, await refused.text()]).toEqual([401, JSON.stringify({ error: { message: "stub: bad key" } })]);
  expect(seen).toEqual([0, 1, 2]);
});

test("Embeddings: a stall answers nothing until the client goes away; unscripted, it is a 404 that is still recorded", async () => {
  stub = await startModelStub([], { embeddings: () => ({ stall: true }) });
  const controller = new AbortController();
  const pending = fetch(`${stub.openaiBase}/embeddings`, { method: "POST", body: JSON.stringify({ model: "e", input: ["a"] }), signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  await expect(pending).rejects.toThrow(/abort/i);
  await stub.close();

  stub = await startModelStub([]);
  const res = await fetch(`${stub.openaiBase}/embeddings`, { method: "POST", body: JSON.stringify({ model: "e", input: ["a"] }) });
  expect(res.status).toBe(404);
  expect(stub.requests.map((r) => r.api)).toEqual(["embeddings"]);
});
