// A conversation's reasoning effort overrides the provider default, and is
// read where the run starts (065-reasoning-effort-control FR-004 – FR-006).
//
//   npm run test:unit -- tests/assistant/conversation-reasoning-override.test.ts
//
// Driven through the path the product uses — the PATCH route the selector
// calls, then `startAssistantRun` and the real converter, down to the body on
// the wire. A test that called `applyReasoning` directly would pass with the
// override never read off the conversation at all, which is the one defect
// worth catching here: the override lives in the conversation file, the model
// call lives three layers down, and nothing in between is obliged to carry it.
//
// "Use default" stores NO override (Clarify): the conversation follows
// whatever the default is at the moment, so clearing it must DELETE the key
// rather than write the current default into the file.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import * as vfs from "../../src/os/vfs";
import { CHATS_DIR, conversationPath } from "../../src/os/chats-dir";
import { startModelStub, writeProvider, type ModelStub } from "../agent/_model-stub";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import { PATCH } from "../../src/app/api/assistant/conversations/[conversationId]/reasoning/route";
import { getConversationReasoningEffort } from "../../src/lib/assistant/conversation-reasoning";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub;

test.beforeEach(async () => {
  env = useTestDataDir("conversation-reasoning-override");
  await vfs.mkdir(CHATS_DIR);
});
test.afterEach(async () => {
  await stub?.close();
  await env.cleanup();
});

const seed = (id: string, extra: Record<string, unknown> = {}) =>
  vfs.writeText(conversationPath(id), JSON.stringify({ id, title: "T", createdAt: 1, agentId: "assistant", messages: [], ...extra }));

const read = async (id: string) => JSON.parse(await vfs.readText(conversationPath(id))) as Record<string, unknown>;

const patch = (id: string, body: unknown) =>
  PATCH(
    new NextRequest(`http://bos.test/api/assistant/conversations/${id}/reasoning`, {
      method: "PATCH",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ conversationId: id }) },
  );

test("PATCH sets the override, and keeps the history", async () => {
  await seed("c-set", { messages: [{ id: "m1", role: "user", content: "hello" }] });

  expect((await patch("c-set", { reasoningEffort: "high" })).status).toBe(200);

  const file = await read("c-set");
  expect(file.reasoningEffort).toBe("high");
  expect(file.messages, "a metadata write never touches the transcript").toHaveLength(1);
  expect(await getConversationReasoningEffort("c-set")).toBe("high");
});

test('PATCH null is "use default" — the key is REMOVED, not set to the default', async () => {
  await seed("c-clear", { reasoningEffort: "high" });

  expect((await patch("c-clear", { reasoningEffort: null })).status).toBe(200);

  const file = await read("c-clear");
  expect("reasoningEffort" in file, "absence is what makes the fallback dynamic").toBe(false);
  expect(await getConversationReasoningEffort("c-clear")).toBeUndefined();
});

test("PATCH refuses a level nobody defined, and an unknown conversation", async () => {
  await seed("c-bad");
  const bad = await patch("c-bad", { reasoningEffort: "maximum" });
  expect(bad.status).toBe(400);
  expect((await bad.json()).error).toContain("reasoningEffort");

  expect((await patch("c-missing", { reasoningEffort: "low" })).status).toBe(404);
});

test("a stored value that is not a level is an error, never read as 'no override'", async () => {
  // Read as absent, the conversation would silently fall back to the provider
  // default while the selector kept showing the user's choice.
  await seed("c-damaged", { reasoningEffort: 7 });
  const err = await getConversationReasoningEffort("c-damaged").catch((e: Error) => e);
  expect((err as Error).message).toContain("c-damaged");
});

// ── the whole path: the conversation's override, down to the wire ───────────

test("the conversation's override reaches the model call", async () => {
  stub = await startModelStub([{ text: ["ok"] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096, reasoningEffort: "low" });
  const agentId = (await createSubAgent({ name: "Thinker", description: "fixture", systemPrompt: "x", tools: [] })).id;
  await seed("c-override", { agentId });
  await patch("c-override", { reasoningEffort: "high" });

  const { run } = await startAssistantRun({ conversationId: "c-override", agentId, message: "hi" });
  await run.done;

  expect(stub.requests[0].body.reasoning_effort, "the conversation's, not the provider's").toBe("high");
});

test("no override: the run follows the provider default as it stands now", async () => {
  stub = await startModelStub([{ text: ["ok"] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096, reasoningEffort: "medium" });
  const agentId = (await createSubAgent({ name: "Default", description: "fixture", systemPrompt: "x", tools: [] })).id;
  await seed("c-default", { agentId });

  const { run } = await startAssistantRun({ conversationId: "c-default", agentId, message: "hi" });
  await run.done;

  expect(stub.requests[0].body.reasoning_effort).toBe("medium");
});

test('an override of "none" turns reasoning off for that conversation only', async () => {
  stub = await startModelStub([{ text: ["ok"] }, { text: ["ok"] }]);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, maxTokens: 4096, reasoningEffort: "high" });
  const agentId = (await createSubAgent({ name: "Quiet", description: "fixture", systemPrompt: "x", tools: [] })).id;
  await seed("c-quiet", { agentId, reasoningEffort: "none" });
  await seed("c-loud", { agentId });

  await (await startAssistantRun({ conversationId: "c-quiet", agentId, message: "hi" })).run.done;
  await (await startAssistantRun({ conversationId: "c-loud", agentId, message: "hi" })).run.done;

  expect(stub.requests[0].body.reasoning_effort, "the quiet conversation asks for nothing").toBeUndefined();
  expect(stub.requests[1].body.reasoning_effort, "and its neighbour is untouched").toBe("high");
});
