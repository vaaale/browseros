// Continue a delegation: the same sub-agent, with its context (080).
//
//   npm run test:unit -- tests/assistant/delegation-continue.test.ts
//
// Before 080 a delegation was one-shot: `runInnerLoop` ran on a blank
// in-memory transcript and dropped it when the tool returned. BMAD 6.12's Build
// sends "patch" findings back to "the step-03 implementation subagent — the
// same one … a fresh launch is not re-engagement"; BOS could only launch a
// fresh one, losing the implementer's context. Driven through the real
// agent_delegate tool in a real run, against the loopback model stub.

import { test, expect } from "@playwright/test";
import { startModelStub, writeProvider, type StubRequest, type StubReply } from "../agent/_model-stub";
import { useTestDataDir } from "../services/_test-env";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { createSubAgent } from "../../src/lib/agent/subagents/store";
import * as vfs from "../../src/os/vfs";
import { CHATS_DIR, conversationPath } from "../../src/os/chats-dir";

type Msg = { role: string; content: unknown };
const messagesOf = (req: StubRequest) => ((req.body as { messages?: Msg[] }).messages ?? []);
const text = (m: Msg) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content));
const systemOf = (req: StubRequest) => messagesOf(req).filter((m) => m.role === "system").map(text).join("\n");
const lastToolResult = (req: StubRequest) => [...messagesOf(req)].reverse().find((m) => m.role === "tool");

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("delegation-continue");
});
test.afterEach(async () => {
  await env.cleanup();
});

async function conversation(id: string, agentId: string): Promise<void> {
  await vfs.mkdir(CHATS_DIR);
  await vfs.writeText(conversationPath(id), JSON.stringify({ id, agentId, messages: [] }));
}

test("the parent re-engages the same implementer: its request carries its earlier turns, and the transcript grows", async () => {
  const root = await createSubAgent({ name: "Continue Root", description: "fixture", systemPrompt: "ROLE-ROOT", tools: ["agent_delegate"] });
  const impl = await createSubAgent({ name: "Continue Impl", description: "fixture", systemPrompt: "ROLE-IMPL", tools: [] });
  let rootTurn = 0;
  const script = (req: StubRequest): StubReply => {
    if (systemOf(req).includes("ROLE-IMPL")) {
      const lastUser = [...messagesOf(req)].reverse().find((m) => m.role === "user");
      return { text: [text(lastUser!).includes("patch Y") ? "patched Y" : "implemented X"] };
    }
    rootTurn += 1;
    if (rootTurn === 1) return { toolCalls: [{ id: "call-1", name: "agent_delegate", arguments: JSON.stringify({ agent: impl.id, task: "implement X" }) }] };
    if (rootTurn === 2) {
      const id = /continue: "([^"]+)"/.exec(text(lastToolResult(req)!))?.[1];
      if (!id) return { text: [`NO-ID in: ${text(lastToolResult(req)!).slice(0, 300)}`] };
      return { toolCalls: [{ id: "call-2", name: "agent_delegate", arguments: JSON.stringify({ continue: id, task: "patch Y" }) }] };
    }
    return { text: ["done"] };
  };
  const stub = await startModelStub(script);
  try {
    writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase });
    await conversation("c-continue", root.id);
    const { run } = await startAssistantRun({ conversationId: "c-continue", agentId: root.id, message: "start" });
    await run.done;

    const implRequests = stub.requests.filter((r) => systemOf(r).includes("ROLE-IMPL"));
    expect(implRequests).toHaveLength(2);
    const continued = messagesOf(implRequests[1]).filter((m) => m.role !== "system").map(text);
    expect(continued[0]).toContain("implement X");
    expect(continued[1]).toContain("implemented X");
    expect(continued.at(-1)).toContain("patch Y");

    const file = JSON.parse(await vfs.readText(conversationPath("c-continue"))) as { delegations?: Record<string, { messages: Msg[] }> };
    const stored = Object.values(file.delegations ?? {});
    expect(stored).toHaveLength(1);
    expect(stored[0].messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
  } finally {
    await stub.close();
  }
});

test("continuing what cannot be continued says why", async () => {
  const root = await createSubAgent({ name: "Continue Root 2", description: "fixture", systemPrompt: "ROLE-ROOT", tools: ["agent_delegate"] });
  const impl = await createSubAgent({ name: "Continue Impl 2", description: "fixture", systemPrompt: "ROLE-IMPL", tools: [] });
  let rootTurn = 0;
  const results: string[] = [];
  const script = (req: StubRequest): StubReply => {
    rootTurn += 1;
    const tool = lastToolResult(req);
    if (tool) results.push(text(tool));
    if (rootTurn === 1) return { toolCalls: [{ id: "u", name: "agent_delegate", arguments: JSON.stringify({ continue: "d-nope", task: "x" }) }] };
    if (rootTurn === 2) return { toolCalls: [{ id: "b", name: "agent_delegate", arguments: JSON.stringify({ continue: "d-nope", agent: impl.id, task: "x" }) }] };
    return { text: ["done"] };
  };
  const stub = await startModelStub(script);
  try {
    writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase });
    await conversation("c-continue-refused", root.id);
    const { run } = await startAssistantRun({ conversationId: "c-continue-refused", agentId: root.id, message: "start" });
    await run.done;
    expect(results[0]).toMatch(/Error: agent_delegate: .*d-nope/);
    expect(results[1]).toMatch(/Error: agent_delegate: .*continue.*agent/i);
  } finally {
    await stub.close();
  }
});
