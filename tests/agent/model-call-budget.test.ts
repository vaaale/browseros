// F-1: at BOS's default output budget, every non-streamed Anthropic call is
// refused before it is sent (spec 056 US1, SC-002; design §8 rows 2 and 21).
//
//   npm run test:unit -- tests/agent/model-call-budget.test.ts
//
// The Anthropic SDK refuses a NON-streamed `messages.create` whose max_tokens
// could take longer than ten minutes — anything above 21,333 throws "Streaming
// is strongly recommended for operations that may take longer than 10
// minutes" without reaching the server. DEFAULT_MAX_TOKENS is 65,535 and
// title.ts asks for 65,535 explicitly, so on an Anthropic-family provider at
// that budget titles, the provider test and every tool loop (memory loops,
// self-improve) failed outright:
//
//   const res = await anthropicClient(c).messages.create({ model, max_tokens, … });   // llm.ts complete()
//   const res = await client.messages.create({ …, max_tokens: c.maxTokens ?? DEFAULT_MAX_TOKENS, … }); // anthropicToolLoop
//
// Driven through the product entry points: generateTitle (the title route's
// callee), the provider-test route, runToolLoop.
//
// Row 21: runToolLoop ran a tool whose arguments were not JSON with `{}` — a
// plausible value — after a bare `catch { /* leave empty */ }`.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub } from "./_model-stub";
import { generateTitle } from "../../src/lib/agent/title";
import { POST as providerTest } from "../../src/app/api/agent/provider/test/route";
import { runToolLoop } from "../../src/lib/agent/llm";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(() => {
  env = useTestDataDir("model-call-budget");
});
test.afterEach(async () => {
  await stub?.close();
  await env.cleanup();
});

test.describe("an Anthropic-family provider at 65,535 max output tokens", () => {
  test("a conversation title is generated, from one streamed request", async () => {
    stub = await startModelStub([{ text: ["Weather in ", "Oslo"] }]);
    writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 65535 });
    expect(await generateTitle("What's the weather in Oslo?", "It is sunny.")).toBe("Weather in Oslo");
    expect(stub.requests.map((r) => ({ streamed: r.streamed, max_tokens: r.body.max_tokens }))).toEqual([{ streamed: true, max_tokens: 65535 }]);
  });

  test("the provider test reports the model's answer, not the SDK's refusal", async () => {
    stub = await startModelStub([{ text: ["OK"] }]);
    writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 65535 });
    const body = (await (await providerTest()).json()) as { ok: boolean; sample?: string; error?: string };
    expect(body.error).toBeUndefined();
    expect(body).toMatchObject({ ok: true, sample: "OK" });
    expect(stub.requests[0]?.streamed).toBe(true);
  });

  test("a tool loop executes its tool and finishes", async () => {
    stub = await startModelStub([{ toolCalls: [{ name: "lookup", arguments: '{"q":"oslo"}' }] }, { text: ["Done."] }]);
    writeProvider(env.dir, { provider: "anthropic", baseUrl: stub.anthropicBase, maxTokens: 65535 });
    const seen: unknown[] = [];
    const result = await runToolLoop({
      system: "s",
      prompt: "look it up",
      tools: { lookup: { parameters: { type: "object" }, execute: async (input) => (seen.push(input), "sunny") } },
    });
    expect(seen).toEqual([{ q: "oslo" }]);
    expect(result).toMatchObject({ text: "Done.", steps: 2 });
    expect(stub.requests.map((r) => r.streamed)).toEqual([true, true]);
  });
});

test("a tool call whose arguments are not JSON is not executed; the model is told why", async () => {
  stub = await startModelStub([{ toolCalls: [{ id: "call_1", name: "lookup", arguments: "{not json" }] }, { text: ["ok"] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase });
  let executed = 0;
  await runToolLoop({
    system: "s",
    prompt: "look it up",
    tools: { lookup: { parameters: { type: "object" }, execute: async () => (executed++, "sunny") } },
  });
  expect(executed).toBe(0);
  const toolMessage = (stub.requests[1].body.messages as { role: string; content: string }[]).at(-1);
  expect(toolMessage).toMatchObject({ role: "tool", content: "Error: lookup: the arguments are not valid JSON" });
});
