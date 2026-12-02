// An item's tools exist only for its own agents, in its own conversations
// (062 US5, FR-008, C-3; design ADR-7, A-8).
//
//   npm run test:unit -- tests/assistant/item-tool-scope.test.ts
//
// Nothing scoped a tool to the conversations of the item that made it (spec
// G-4): the role-play designer's tools act on "the character of this designer
// conversation", and offered anywhere else they would act on nothing — or on
// the wrong thing. Nor did BOS keep an item's agent in its item's conversations
// (A-8): `visibility: item` said so, and `startAssistantRun` never checked it.
//
// What the model is OFFERED is read from the loopback model stub's recorded
// request; what it may RUN, from a call the stub's reply makes anyway. The
// item is the real thing: installed, loaded, its tools registered through
// `sdk.registerTool`.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub, type StubReply } from "../agent/_model-stub";
import { installOwnItem, resetItemPlugins } from "../apps/_item-fixture";
import { studio } from "../apps/_item-tools-fixture";
import { createSubAgent, setAgentCapabilities } from "../../src/lib/agent/subagents/store";
import { RunRequestError, startAssistantRun } from "../../src/lib/assistant/start-run";
import { assistantTools } from "../../src/lib/assistant/registry";
import { POST as runsPost } from "../../src/app/api/assistant/runs/route";
import type { Run } from "../../src/lib/assistant/run-manager";
import type { ToolContext } from "../../src/lib/assistant/tools";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub | undefined;
test.beforeEach(() => {
  env = useTestDataDir("item-tool-scope");
  (globalThis as { __fxToolCalls?: unknown[] }).__fxToolCalls = [];
});
test.afterEach(async () => {
  await resetItemPlugins();
  (globalThis as { __fxToolCalls?: unknown[] }).__fxToolCalls = [];
  await stub?.close();
  stub = undefined;
  await env.cleanup();
});

const agentMd = (name: string, tools: string[], opts: { discovery?: boolean; deferred?: string[] } = {}) =>
  `---\nname: ${name}\ndescription: an item agent\nvisibility: item\n${opts.discovery === false ? "discovery: false\n" : ""}tools: [${tools.join(", ")}]\n${
    opts.deferred ? `deferredTools: [${opts.deferred.join(", ")}]\n` : ""
  }---\nYou are ${name}.\n`;

/** The model: call `calls` on its first turn, then answer "done". */
async function model(calls: { name: string; args: unknown }[]): Promise<void> {
  const replies: StubReply[] = [
    { toolCalls: calls.map((c, i) => ({ id: `call_${i}`, name: c.name, arguments: JSON.stringify(c.args) })) },
    { text: ["done"] },
    { text: ["done"] },
    { text: ["done"] },
  ];
  stub = await startModelStub(replies);
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase, apiKey: "k", maxTokens: 512 });
}

/** The tool names a model request offered. */
const offered = (index = 0): string[] =>
  ((stub!.requests.filter((r) => r.api !== "embeddings")[index]?.body.tools as { function?: { name: string }; name?: string }[] | undefined) ?? []).map(
    (t) => t.function?.name ?? t.name ?? "",
  );

async function run(conversationId: string, agentId: string): Promise<Run> {
  const { run: r } = await startAssistantRun({ conversationId, agentId, message: "go" });
  await r.done;
  return r;
}
const results = (r: Run) => r.events.filter((e) => e.type === "tool_result").map((e) => String((e as { result: unknown }).result));
const own = (itemId: string) => `app.${itemId}.${randomUUID()}`;

let seq = 0;
/** A second item, with no tools of its own: an app and one agent. */
async function plainItem(agentId: string, md: string): Promise<string> {
  const id = `plain-${process.pid}-${++seq}`;
  await installOwnItem({ id, name: "Plain", files: { [`agents/${agentId}/AGENT.md`]: md, "app/index.html": "<!doctype html>" } });
  return id;
}

test("its own agent, in its own conversation, is offered the tool and runs it (US5 AS-2)", async () => {
  const id = await studio("", { designer: agentMd("Designer", ["fx_echo"], { discovery: false }) });
  await model([{ name: "fx_echo", args: { text: "hi" } }]);

  const r = await run(own(id), "designer");

  expect(offered()).toContain("fx_echo");
  expect(results(r)).toEqual(["echo:hi"]);
});

test("its own agent whose tools do not grant it: neither offered nor runnable", async () => {
  const id = await studio("", { designer: agentMd("Designer", ["fx_echo"], { discovery: false }) });
  await setAgentCapabilities("designer", { tools: ["fx_slow"] });
  await model([{ name: "fx_echo", args: { text: "hi" } }]);

  const r = await run(own(id), "designer");

  expect(offered()).not.toContain("fx_echo");
  expect(results(r)).toEqual(["Error: fx_echo: not available to this agent"]);
});

test("BOS's own agent granted the tool, in a BOS conversation: neither offered nor runnable (US5 AS-1)", async () => {
  await studio();
  const bosAgent = await createSubAgent({ name: `Granted ${process.pid}`, description: "fixture", systemPrompt: "fixture", tools: ["fx_echo"] });
  await model([{ name: "fx_echo", args: { text: "hi" } }]);

  const r = await run(`c-scope-${randomUUID()}`, bosAgent.id);

  expect(offered()).not.toContain("fx_echo");
  expect(results(r)).toEqual(["Error: fx_echo: not available to this agent"]);
  expect((globalThis as { __fxToolCalls?: unknown[] }).__fxToolCalls).toEqual([]);
});

test("another item's agent, granted the tool, in ITS item's conversation: neither", async () => {
  await studio();
  const rival = await plainItem("rival", agentMd("Rival", ["fx_echo"], { discovery: false }));
  await model([{ name: "fx_echo", args: { text: "hi" } }]);

  const r = await run(own(rival), "rival");

  expect(offered()).not.toContain("fx_echo");
  expect(results(r)).toEqual(["Error: fx_echo: not available to this agent"]);
});

test("find_tools lists the tool exactly where it is offered", async () => {
  const id = await studio("", { scout: agentMd("Scout", ["fx_echo"], { deferred: ["fx_echo"] }) });
  await model([{ name: "find_tools", args: { query: "echo" } }]);
  const inItsConversation = await run(own(id), "scout");
  expect(results(inItsConversation)[0]).toContain("fx_echo");
  await stub!.close();

  const bosAgent = await createSubAgent({ name: `Finder ${process.pid}`, description: "fixture", systemPrompt: "fixture", tools: ["fx_echo"] });
  await model([{ name: "find_tools", args: { query: "echo" } }]);
  const elsewhere = await run(`c-scope-${randomUUID()}`, bosAgent.id);
  expect(results(elsewhere)[0]).not.toContain("fx_echo");
});

test("an ephemeral agent its agent delegates to does not get the item's tools", async () => {
  const id = await studio("", { designer: agentMd("Designer", ["fx_echo", "agent_delegate"], { discovery: false }) });
  await model([{ name: "agent_delegate", args: { ephemeralName: "Helper", ephemeralType: "local", ephemeralSystemPrompt: "You help.", task: "say hi" } }]);

  await run(own(id), "designer");

  expect(offered(0)).toContain("fx_echo");
  expect(offered(1), "the delegated agent's request").not.toContain("fx_echo");
});

test("called directly with a BOS conversation's context, the bridge refuses — naming tool, item, conversation and agent", async () => {
  const id = await studio();
  const ctx = { conversationId: "c-direct", agentId: "default_agent", runId: "r-direct", signal: new AbortController().signal, onEvent: () => {}, elicit: async () => "" } as ToolContext;

  const err = await assistantTools().fx_echo.execute!({ text: "hi" }, ctx).then(
    () => undefined,
    (e: unknown) => e as Error,
  );

  expect(err?.message).toContain('"fx_echo"');
  expect(err?.message).toContain(id);
  expect(err?.message).toContain("c-direct");
  expect(err?.message).toContain("default_agent");
  expect((globalThis as { __fxToolCalls?: unknown[] }).__fxToolCalls).toEqual([]);
});

test.describe("an item's agent runs only in its item's conversations (A-8)", () => {
  test("startAssistantRun refuses it in a BOS conversation and in another item's — 403, naming the item", async () => {
    await studio();
    const other = await plainItem("other", agentMd("Other", []));
    for (const conversationId of [`c-${randomUUID()}`, own(other)]) {
      const err = await startAssistantRun({ conversationId, agentId: "designer", message: "go" }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err, conversationId).toBeInstanceOf(RunRequestError);
      expect((err as RunRequestError).status).toBe(403);
      expect((err as Error).message).toMatch(/"designer" belongs to the item Studio and runs only in that item's own conversations/);
    }
  });

  test("POST /api/assistant/runs answers 403", async () => {
    await studio();
    const res = await runsPost(
      new NextRequest("http://localhost/api/assistant/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId: `c-${randomUUID()}`, agentId: "designer", message: "go" }),
      }),
    );
    expect(res.status).toBe(403);
  });
});
