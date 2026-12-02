// The gateway's ONE call policy, `callServerToolRaw`, for every caller (062
// US2, FR-002, FR-004, FR-011; design ADR-1, A-1, A-2, A-3).
//
//   npm run test:unit -- tests/mcp/gateway-call-policy.test.ts
//
// Before 062 the policy was built for one short call (spec G-2):
//
//     const res = await client.callTool({ name: tool, arguments: adaptedArgs },
//       undefined, { timeout: 280_000, resetTimeoutOnProgress: true });
//
// no abort signal, no progress passed on, no caller's limit; every failure one
// sentence (`No MCP server "x" available to this agent.` for an unconfigured
// server AND for one the agent may not use, naming neither the agent nor the
// fix); nothing logged per call; and an agent id no agent has was allowed
// EVERY server (`isAllowed(undefined, …)` is "all").
//
// Driven against a real MCP server on loopback (tests/mcp/_mcp-http-stub.ts),
// as each caller makes the call: directly (the routes, an item), and through a
// scripted run's `mcp_tool_call` (the Assistant).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { captureLogs, type LogRecord } from "../_capture-logs";
import { startMcpHttpStub, type McpHttpStub } from "./_mcp-http-stub";
import { callServerToolRaw, mcpRequestOptions, MCP_CALL_TIMEOUT_MS } from "../../src/lib/mcp/gateway";
import { createSubAgent, setAgentCapabilities } from "../../src/lib/agent/subagents/store";
import { setInRunAgent, clearInRunAgent } from "../../src/lib/agent/subagents/in-run-agents";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { POST as cancelRoute } from "../../src/app/api/assistant/runs/[runId]/cancel/route";
import type { Agent } from "../../src/lib/agent/subagents/types";

let env: ReturnType<typeof useTestDataDir>;
let stub: McpHttpStub;
let previousScripted: string | undefined;
let seq = 0;

test.beforeEach(async () => {
  env = useTestDataDir("gateway-call-policy");
  stub = await startMcpHttpStub();
  writeFileSync(
    join(env.dir, "mcp-servers.json"),
    JSON.stringify([
      { name: "stub", transport: "http", endpoint: stub.endpoint },
      { name: "elsewhere", transport: "http", endpoint: "http://127.0.0.1:9/mcp" },
    ]),
  );
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(async () => {
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await stub.close();
  await env.cleanup();
});

/** A persisted agent allowed `mcp` (unset: every server — BOS's own reading). */
async function agent(mcp?: string[], tools: string[] = []): Promise<string> {
  const a = await createSubAgent({ name: `MCP Caller ${process.pid}-${++seq}`, description: "fixture", systemPrompt: "fixture", tools });
  if (mcp) await setAgentCapabilities(a.id, { mcp });
  return a.id;
}

const gatewayLines = (records: LogRecord[]) => records.filter((r) => r.component === "mcp.gateway");

test.describe("a stop, progress and a limit (US2)", () => {
  test("an aborted call rejects with the signal's own reason, and the server is told to cancel", async () => {
    const agentId = await agent(["stub"]);
    const stop = new AbortController();
    const call = callServerToolRaw("stub", "stall", {}, { agentId, caller: "test", signal: stop.signal });
    await expect.poll(() => stub.count("tools/call")).toBe(1);
    stop.abort();
    const err = await call.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBe(stop.signal.reason);
    await expect.poll(() => stub.count("notifications/cancelled"), { timeout: 1000 }).toBe(1);
  });

  test("onProgress receives each progress notification, in order", async () => {
    const agentId = await agent(["stub"]);
    const seen: { progress: number; total?: number }[] = [];
    const out = await callServerToolRaw("stub", "slow", { ms: 150 }, { agentId, caller: "test", onProgress: (p) => seen.push({ progress: p.progress, total: p.total }) });
    expect(out.error).toBeUndefined();
    expect(seen).toEqual([
      { progress: 1, total: 3 },
      { progress: 2, total: 3 },
      { progress: 3, total: 3 },
    ]);
  });

  test("a caller's limit applies: timeoutMs 200 on a call that never answers is a timeout failure naming 200 ms", async () => {
    const agentId = await agent(["stub"]);
    const out = await callServerToolRaw("stub", "stall", {}, { agentId, caller: "test", timeoutMs: 200 });
    expect(out.failure).toEqual({ kind: "timeout", server: "stub", tool: "stall", timeoutMs: 200 });
    expect(out.error).toContain("200 ms");
  });

  test("no limit given: today's — 280 s, reset on progress (US2 AS-3); a limit given is used as is", () => {
    expect(MCP_CALL_TIMEOUT_MS).toBe(280_000);
    expect(mcpRequestOptions({})).toEqual({ timeout: 280_000, resetTimeoutOnProgress: true });
    expect(mcpRequestOptions({ timeoutMs: 200 })).toMatchObject({ timeout: 200, resetTimeoutOnProgress: true });
  });

  test("a tool that ran and failed is a RESULT with isError — never a failure", async () => {
    const agentId = await agent(["stub"]);
    const out = await callServerToolRaw("stub", "fails", {}, { agentId, caller: "test" });
    expect(out.failure).toBeUndefined();
    expect(out.result?.isError).toBe(true);
  });
});

test.describe("one log line per call (A-1)", () => {
  test("ok, tool-error, failed, refused, aborted — each names server, tool, agent and caller, and no argument enters it", async () => {
    const agentId = await agent(["stub"]);
    const who = { agentId, caller: "item:fixture" };
    const stop = new AbortController();
    const { records } = await captureLogs(async () => {
      await callServerToolRaw("stub", "echo", { text: "SENTINEL-ARGUMENT-062" }, who);
      await callServerToolRaw("stub", "fails", {}, who);
      await callServerToolRaw("stub", "stall", {}, { ...who, timeoutMs: 100 });
      await callServerToolRaw("elsewhere", "echo", { text: "x" }, { agentId: await agent(["stub"]), caller: "item:fixture" });
      const aborted = callServerToolRaw("stub", "stall", {}, { ...who, signal: stop.signal });
      await expect.poll(() => stub.calls().filter((c) => c === "stall").length).toBe(2);
      stop.abort();
      await aborted.then(
        () => undefined,
        (e: unknown) => e,
      );
    });
    const lines = gatewayLines(records);
    expect(lines.map((l) => (l.data as { outcome: string }).outcome)).toEqual(["ok", "tool-error", "failed", "refused", "aborted"]);
    expect(lines.map((l) => l.level)).toEqual(["info", "info", "warn", "warn", "info"]);
    for (const line of lines) {
      expect(line.data).toMatchObject({ tool: expect.any(String), caller: "item:fixture", agentId: expect.any(String), server: expect.any(String) });
    }
    expect((lines[2].data as { failure: { kind: string } }).failure.kind).toBe("timeout");
    expect(JSON.stringify(records)).not.toContain("SENTINEL-ARGUMENT-062");
  });
});

test.describe("refusals name both sides (A-2, A-3)", () => {
  test("an unconfigured server: no-such-server, naming Settings → MCP Servers", async () => {
    const agentId = await agent();
    const out = await callServerToolRaw("nowhere", "echo", { text: "x" }, { agentId, caller: "test" });
    expect(out.failure).toEqual({ kind: "no-such-server", server: "nowhere" });
    expect(out.error).toBe('no MCP server named "nowhere" is configured (Settings → MCP Servers)');
  });

  test("a server outside the agent's list: not-allowed, naming server, agent and Settings → Agents", async () => {
    const agentId = await agent(["elsewhere"]);
    const { getAgentById } = await import("../../src/lib/agent/subagents/store");
    const name = (await getAgentById(agentId))!.name;
    const out = await callServerToolRaw("stub", "echo", { text: "x" }, { agentId, caller: "test" });
    expect(out.failure).toEqual({ kind: "not-allowed", server: "stub", agentId, agentName: name });
    // Settings → Agents lists an agent by its NAME, so the path the user is
    // sent to says the name; the id follows it to tell two of a name apart.
    // It said the id alone (`Settings → Agents → mcp-caller-1234-7 → MCP`),
    // which is no row on that page.
    expect(out.error).toBe(
      `MCP server "stub" is not allowed for agent ${name} (${JSON.stringify(agentId)}) — allow it in Settings → Agents → ${name} → MCP`,
    );
    expect(stub.count("tools/call")).toBe(0);
  });

  test("an agent id no agent has: unknown-agent — and the server saw nothing (it used to be allowed every server)", async () => {
    const out = await callServerToolRaw("stub", "echo", { text: "x" }, { agentId: "no-such-agent-062", caller: "test" });
    expect(out.failure).toEqual({ kind: "unknown-agent", agentId: "no-such-agent-062" });
    expect(out.error).toContain('no agent "no-such-agent-062"');
    expect(stub.received).toEqual([]);
  });

  test("a headless run's in-memory agent, named with its runId, is resolved and allowed", async () => {
    const runId = `run-062-${++seq}`;
    setInRunAgent(runId, { id: "ephemeral-062", name: "Ephemeral", description: "", type: "local", systemPrompt: "", mcp: ["stub"] } as Agent);
    try {
      const out = await callServerToolRaw("stub", "echo", { text: "hi" }, { agentId: "ephemeral-062", caller: "assistant", runId });
      expect(out.failure).toBeUndefined();
      expect(out.result?.structuredContent).toEqual({ echoed: "hi" });
    } finally {
      clearInRunAgent(runId);
    }
  });
});

test.describe("the Assistant's mcp_tool_call (FR-004: every caller)", () => {
  async function run(agentId: string, args: Record<string, unknown>, conversationId: string) {
    const script = { turns: [{ text: "calling", tools: [{ name: "mcp_tool_call", args }] }, { text: "done" }] };
    return (await startAssistantRun({ conversationId, agentId, message: `@@e2e ${JSON.stringify(script)}` })).run;
  }

  test("progress arrives as tool_progress events shaped mcp_progress", async () => {
    const agentId = await agent(["stub"], ["mcp_tool_call"]);
    const r = await run(agentId, { server: "stub", tool: "slow", args: JSON.stringify({ ms: 150 }) }, `c-062-progress-${++seq}`);
    await r.done;
    const progress = r.events.filter((e) => e.type === "tool_progress").map((e) => (e as { event: unknown }).event);
    expect(progress).toEqual([
      { type: "mcp_progress", mcp: { server: "stub", tool: "slow" }, progress: 1, total: 3 },
      { type: "mcp_progress", mcp: { server: "stub", tool: "slow" }, progress: 2, total: 3 },
      { type: "mcp_progress", mcp: { server: "stub", tool: "slow" }, progress: 3, total: 3 },
    ]);
  });

  test("a stopped run tells the server to cancel within a second", async () => {
    const agentId = await agent(["stub"], ["mcp_tool_call"]);
    const r = await run(agentId, { server: "stub", tool: "stall", args: "{}" }, `c-062-cancel-${++seq}`);
    await expect.poll(() => stub.count("tools/call")).toBe(1);
    const stoppedAt = Date.now();
    const res = await cancelRoute(new NextRequest(`http://bos.local/api/assistant/runs/${r.id}/cancel`, { method: "POST" }), {
      params: Promise.resolve({ runId: r.id }),
    });
    expect(res.status).toBe(200);
    await expect.poll(() => stub.count("notifications/cancelled"), { timeout: 1000 }).toBe(1);
    expect(Date.now() - stoppedAt).toBeLessThan(1000);
    await r.done;
  });
});
