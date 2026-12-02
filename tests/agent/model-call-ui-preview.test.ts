// UI Preview generation streams on every provider API, sends the configured
// output budget, and reaches a Responses-API provider through the Responses API
// (spec 056 US3-AS1, FR-016; design §8 row 4).
//
//   npm run test:unit -- tests/agent/model-call-ui-preview.test.ts
//
// src/lib/a2ui/service.ts built its own clients and asked for one JSON body:
//
//   const res = await client.messages.create({ …, tool_choice: { type: "tool", name } });   // Anthropic
//   const res = await client.chat.completions.create({ …, tool_choice: … });               // everything else
//
// — no budget on the OpenAI branch, and an `openai-responses` provider sent
// through Chat Completions. Driven through generateA2UI, the /api/a2ui route's
// callee.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub, type StubReply } from "./_model-stub";
import { generateA2UI } from "../../src/lib/a2ui/service";

const RENDER: StubReply = {
  toolCalls: [{
    name: "render_a2ui",
    arguments: JSON.stringify({
      surfaceId: "s1",
      components: [{ id: "root", component: "Column", children: ["t"] }, { id: "t", component: "Text", text: "Hi" }],
    }),
  }],
};

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(async () => {
  env = useTestDataDir("model-call-ui-preview");
  stub = await startModelStub([RENDER]);
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

const cases = [
  { provider: "anthropic", api: "anthropic-messages", budget: { max_tokens: 4096 }, forced: { type: "tool", name: "render_a2ui" } },
  { provider: "openai-compatible", api: "chat-completions", budget: { max_tokens: 4096 }, forced: { type: "function", function: { name: "render_a2ui" } } },
  { provider: "openai", api: "chat-completions", budget: { max_completion_tokens: 4096 }, forced: { type: "function", function: { name: "render_a2ui" } } },
  { provider: "openai-responses", api: "responses", budget: { max_output_tokens: 4096 }, forced: { type: "function", name: "render_a2ui" } },
] as const;

for (const c of cases) {
  test(`${c.provider}: the render call arrives from one streamed request that forces the render tool and carries the budget`, async () => {
    writeProvider(env.dir, { provider: c.provider, baseUrl: c.api === "anthropic-messages" ? stub.anthropicBase : stub.openaiBase, maxTokens: 4096 });
    const result = await generateA2UI({ description: "a greeting", signal: new AbortController().signal });
    expect(result).toMatchObject({ ok: true, surfaceId: "s1" });

    expect(stub.requests).toHaveLength(1);
    const [req] = stub.requests;
    expect(req.api).toBe(c.api);
    expect(req.streamed).toBe(true);
    expect(req.body).toMatchObject({ ...c.budget, tool_choice: c.forced });
  });
}
