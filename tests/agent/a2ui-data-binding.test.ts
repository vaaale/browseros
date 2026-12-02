// Generating a surface with its content bound in (Workflows US24, FR-108;
// design §34.8).
//
//   npm run test:unit -- tests/agent/a2ui-data-binding.test.ts
//
// generateA2UI took only a description, so a surface showing a workflow step's
// work — twelve beats, each a paragraph — could get that work only by the
// generating model retyping it into literal Text props: long, slow, and free to
// paraphrase the very text the user is asked to review. With `data`, the
// content goes into the surface's data model verbatim and the model only binds
// to it.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub, type StubReply } from "./_model-stub";
import { generateA2UI } from "../../src/lib/a2ui/service";

const RENDER: StubReply = {
  toolCalls: [{
    name: "render_a2ui",
    arguments: JSON.stringify({
      surfaceId: "beats",
      components: [{ id: "root", component: "Column", children: ["t"] }, { id: "t", component: "Text", text: { path: "/beats/0/text" } }],
      // The model's own data must never replace the caller's.
      data: { beats: [{ id: "b1", text: "a paraphrase" }] },
    }),
  }],
};

const DATA = {
  beats: [
    { id: "b1", text: "Mara finds the letter under the floorboard and reads it twice, slowly, before she understands what it means for her brother." },
    { id: "b2", text: "She burns it." },
  ],
  comments: {},
};

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;
test.beforeEach(async () => {
  env = useTestDataDir("a2ui-data-binding");
  stub = await startModelStub([RENDER]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096 });
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

/** The system prompt the generation was given. */
function systemPrompt(): string {
  const body = stub.requests[0].body as { messages: { role: string; content: string }[] };
  return body.messages.find((m) => m.role === "system")!.content;
}

test("with data, the surface's data model is the caller's data, verbatim", async () => {
  const result = await generateA2UI({ description: "each beat with a comment field", data: DATA, signal: new AbortController().signal });
  expect(result.ok).toBe(true);
  const dataOps = result.operations.filter((op) => "updateDataModel" in op);
  expect(dataOps).toEqual([{ version: "v0.9", updateDataModel: { surfaceId: "beats", path: "/", value: DATA } }]);
});

test("with data, the prompt shows its shape and says to bind to it, not restate it", async () => {
  await generateA2UI({ description: "each beat with a comment field", data: DATA, signal: new AbortController().signal });
  const prompt = systemPrompt();
  expect(prompt).toContain("## Data");
  expect(prompt).toContain("/beats: array of 2");
  expect(prompt).toContain("/beats/0/text: string");
  expect(prompt).toContain('{"path": ');
  expect(prompt).toMatch(/never (restate|copy)/i);
  // Long strings are cut in the shape — the model binds to them, it does not need them whole.
  expect(prompt).not.toContain(DATA.beats[0].text);
});

test("the prompt describes submit, markdown text and VFS media paths", async () => {
  await generateA2UI({ description: "a form", signal: new AbortController().signal });
  const prompt = systemPrompt();
  expect(prompt).toContain('"name": "submit"');
  expect(prompt).toMatch(/markdown/i);
  expect(prompt).toContain("/Videos/");
});

test("a scripted generation (an e2e rehearsal) binds the caller's data too — the contract does not depend on the model", async () => {
  const before = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
  try {
    const ops = [
      { version: "v0.9", createSurface: { surfaceId: "s9", catalogId: "https://a2ui.org/specification/v0_9/basic_catalog.json" } },
      { version: "v0.9", updateComponents: { surfaceId: "s9", components: [{ id: "root", component: "Text", text: { path: "/beats/0/text" } }] } },
    ];
    const result = await generateA2UI({ description: `@@e2e ${JSON.stringify({ operations: ops })}`, data: DATA, signal: new AbortController().signal });
    expect(result.operations).toEqual([...ops, { version: "v0.9", updateDataModel: { surfaceId: "s9", path: "/", value: DATA } }]);
    expect(stub.requests).toHaveLength(0);
  } finally {
    if (before === undefined) delete process.env.BOS_E2E_SCRIPTED;
    else process.env.BOS_E2E_SCRIPTED = before;
  }
});
