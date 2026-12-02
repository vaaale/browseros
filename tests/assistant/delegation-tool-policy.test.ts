// A caller's tool policy (`RunToolPolicy`: the ceiling and the per-call veto)
// holds in every LOCAL delegation the run makes, not only in the run itself.
//
// Reproduction: GitLab triage sets a policy on the run it starts — the triage or
// approved tool set, and "no GitLab write carrying `/approve`" — and the gate
// and the veto were applied to that run's own tools only. A delegation runs a
// SECOND agent loop (`runInnerLoop`) with the delegated agent's own gate and
// the parent run's full tool map: an agent that holds the GitLab MCP server,
// delegated to from an approved run, could post `/approve` and approve the
// issue's next gate itself.
//
// Expected: the policy travels with the run's ToolContext (`ctx.toolPolicy`)
// into every inner loop, which enforces it exactly as the top-level loop does
// (`runAgentLoop`'s `toolPolicy`) and hands it on to ITS tools — one
// inheritance mechanism for named, ephemeral and surface delegations alike.
//
//   npm run test:unit -- tests/assistant/delegation-tool-policy.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { startModelStub, writeProvider, type ModelStub, type StubRequest, type StubReply } from "../agent/_model-stub";
import { runInnerLoop } from "../../src/lib/assistant/inner-loop";
import type { Run } from "../../src/lib/assistant/run-manager";
import type { AssistantTool, ToolContext } from "../../src/lib/assistant/tools";
import * as vfs from "../../src/os/vfs";
import { CHATS_DIR, conversationPath } from "../../src/os/chats-dir";

let env: ReturnType<typeof useTestDataDir>;
let stub: ModelStub | undefined;
test.beforeEach(() => {
  env = useTestDataDir("delegation-tool-policy");
});
test.afterEach(async () => {
  await stub?.close();
  stub = undefined;
  await env.cleanup();
});

test("a delegated agent holding the GitLab MCP cannot post /approve, and its own delegations inherit the policy", async () => {
  const conversationId = "c-delegation-policy";
  await vfs.mkdir(CHATS_DIR);
  await vfs.writeText(conversationPath(conversationId), JSON.stringify({ id: conversationId, agentId: "parent", messages: [] }));

  const executed: { tool: string; args: Record<string, unknown>; policy: boolean }[] = [];
  const recorder = (name: string): AssistantTool => ({
    name,
    description: name,
    parameters: { type: "object" },
    execution: "server",
    execute: async (args, ctx) => {
      executed.push({ tool: name, args, policy: Boolean((ctx as ToolContext & { toolPolicy?: unknown }).toolPolicy) });
      return "ok";
    },
  });
  const tools: Record<string, AssistantTool> = {
    mcp_tool_call: recorder("mcp_tool_call"),
    run_command: recorder("run_command"),
    agent_delegate: recorder("agent_delegate"),
  };

  stub = await startModelStub((req: StubRequest): StubReply => {
    const messages = (req.body as { messages?: { role: string }[] }).messages ?? [];
    if (messages.some((m) => m.role === "tool")) return { text: ["done"] };
    return {
      toolCalls: [
        { id: "c-approve", name: "mcp_tool_call", arguments: JSON.stringify({ server: "gitlab-mcp", tool: "create_note", arguments: { body: "/approve" } }) },
        { id: "c-run", name: "run_command", arguments: JSON.stringify({ command: "id" }) },
        { id: "c-read", name: "mcp_tool_call", arguments: JSON.stringify({ server: "gitlab-mcp", tool: "get_issue", arguments: { iid: 5 } }) },
        { id: "c-nested", name: "agent_delegate", arguments: JSON.stringify({ agent: "another", task: "go" }) },
      ],
    };
  });
  writeProvider(env.dir, { provider: "openai-compatible", baseUrl: stub.openaiBase });

  const parentRun = { id: "headless-parent", conversationId, agentId: "parent", tools, toolTimeoutMs: 30_000 } as unknown as Run;
  const ctx = {
    signal: new AbortController().signal,
    conversationId,
    agentId: "parent",
    runId: "headless-parent",
    delegationDepth: 0,
    onEvent: () => {},
    elicit: async () => "",
    // The approved run's policy: its ceiling, and the GitLab-write veto.
    toolPolicy: {
      allow: new Set(["mcp_tool_call", "agent_delegate"]),
      refuse: (tool: string, args: Record<string, unknown>) => (tool === "mcp_tool_call" && JSON.stringify(args).includes("/approve") ? "no /approve" : undefined),
    },
  } as unknown as ToolContext;
  // The DELEGATED agent's own gate grants all three.
  const gate = { allow: new Set(Object.keys(tools)), deferred: new Set<string>(), registryIds: new Set(Object.keys(tools)), descriptions: {} };

  const result = await runInnerLoop(parentRun, ctx, { systemPrompt: async () => "delegated", gate, kind: "named", hookAgentId: "child" }, "do it", 4);

  expect(result.reason).toBe("completed");
  const ran = executed.map((e) => `${e.tool}:${JSON.stringify(e.args)}`);
  expect(ran.some((r) => r.includes("/approve")), "the veto holds in the delegation").toBe(false);
  expect(executed.map((e) => e.tool), "the ceiling holds in the delegation").not.toContain("run_command");
  expect(executed.find((e) => e.tool === "mcp_tool_call"), "what the policy allows still runs").toBeTruthy();
  const nested = executed.find((e) => e.tool === "agent_delegate");
  expect(nested?.policy, "and the delegation's own tools receive the policy, to hand on").toBe(true);
  const settled = result.results.map((r) => `${r.tool}:${r.result ?? ""}`);
  expect(settled.some((r) => r.startsWith("mcp_tool_call:Error:") && r.includes("no /approve"))).toBe(true);
  expect(settled.some((r) => r.startsWith("run_command:Error:") && r.includes("not available"))).toBe(true);
});
