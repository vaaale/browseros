// A stdio MCP server keeps ONE live session across calls, shared by every
// caller (062 US3, FR-005, C-2, SC-002; design ADR-2, A-4).
//
//   npm run test:unit -- tests/mcp/stdio-sessions.test.ts
//
// Before 062 every call connected anew — `connectMcpClient(cfg)` per call,
// `client.listTools()` before every call, `closeQuietly(client)` after — and for
// a stdio server a connect is a process start: one role-play image (upload,
// validate, run, wait, fetch) was five `uvx comfy-mcp` start-ups and five
// tools/list.
//
// The server is real — tests/mcp/_stdio-fixture-server.mjs, started through the
// process helper — and reports its own pid and how many tools/list it answered
// (`stats`), so "one process" and "listed once" are read from the server, not
// from BOS's bookkeeping. The pool lives in another process's lifetime and
// must be one per BOS process across module instances: both crossed here.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { useTestDataDir } from "../services/_test-env";
import { freshModule } from "../services/_fresh-module";
import { alive } from "../process/_fixture";
import { callServerToolRaw } from "../../src/lib/mcp/gateway";
import { _closeAllMcpSessionsForTests, _setStdioIdleMsForTests, _stdioSessionsForTests, openSession } from "../../src/lib/mcp/sessions";
import { _setStdioConnectTimeoutMsForTests } from "../../src/lib/mcp/client";
import { addMcpServer, removeMcpServer } from "../../src/lib/mcp/store";
import { writeFileAtomic } from "../../src/os/atomic-write";
import { createSubAgent, setAgentCapabilities } from "../../src/lib/agent/subagents/store";
import { mcpTools } from "../../src/lib/assistant/tools/server/mcp";
import { _inFlightPidsForTests } from "../../src/lib/process";
import type { McpServerConfig } from "../../src/lib/mcp/types";
import type { ToolContext } from "../../src/lib/assistant/tools";

const FIXTURE = path.join(__dirname, "_stdio-fixture-server.mjs");
const SERVER: McpServerConfig = { name: "fx", transport: "stdio", command: process.execPath, args: [FIXTURE] };

let env: ReturnType<typeof useTestDataDir>;
let who: { agentId: string; caller: string };

test.beforeEach(async () => {
  env = useTestDataDir("stdio-sessions");
  writeFileSync(path.join(env.dir, "mcp-servers.json"), JSON.stringify([SERVER]));
  // No MCP list: BOS's own agents' reading, every server.
  who = { agentId: (await createSubAgent({ name: `Stdio Caller ${process.pid}`, description: "fixture", systemPrompt: "fixture", tools: [] })).id, caller: "test" };
  // 072: an agent reaches only the MCP servers its list names.
  await setAgentCapabilities(who.agentId, { mcp: ["fx"] });
});
test.afterEach(async () => {
  await _closeAllMcpSessionsForTests();
  _setStdioIdleMsForTests(null);
  _setStdioConnectTimeoutMsForTests(null);
  await env.cleanup();
});

async function stats(): Promise<{ pid: number; listCalls: number }> {
  const out = await callServerToolRaw("fx", "stats", {}, who);
  if (out.failure) throw new Error(out.error);
  return JSON.parse((out.result.content as { text: string }[])[0].text);
}

const gone = (pid: number) => expect.poll(() => alive(pid), { timeout: 8000 }).toBe(false);

test.describe("one process, listed once (US3 AS-1, SC-002)", () => {
  test("five calls in a row: one process, and its tools listed once", async () => {
    const seen = [];
    for (let i = 0; i < 5; i++) seen.push(await stats());
    expect(new Set(seen.map((s) => s.pid)).size).toBe(1);
    expect(seen.at(-1)!.listCalls).toBe(1);
  });

  test("two calls at once: both answered by one process", async () => {
    const [a, b] = await Promise.all([
      callServerToolRaw("fx", "sleep", { ms: 200 }, who),
      callServerToolRaw("fx", "sleep", { ms: 200 }, who),
    ]);
    expect(a.failure ?? b.failure).toBeUndefined();
    const { listCalls } = await stats();
    expect(listCalls).toBe(1);
    expect(_stdioSessionsForTests().map((s) => s.name)).toEqual(["fx"]);
  });

  test("idle past its time, the process ends; the next call starts another", async () => {
    _setStdioIdleMsForTests(200);
    const { pid } = await stats();
    await gone(pid);
    expect((await stats()).pid).not.toBe(pid);
  });

  test("discovery (mcp_tool_search on the server) uses the same session — nothing new starts, nothing is listed again", async () => {
    const first = await stats();
    const ctx = { agentId: who.agentId, runId: "run-stdio", conversationId: "c-stdio", signal: new AbortController().signal } as ToolContext;
    const found = await mcpTools().mcp_tool_search.execute!({ query: "sleep", server: "fx" }, ctx);
    expect(String(found)).toContain('"sleep"');
    const after = await stats();
    expect(after).toEqual({ pid: first.pid, listCalls: 1 });
  });
});

test.describe("settings changed, server removed, process died (FR-005, US3 AS-2)", () => {
  test("its env changed while a call runs: that call answers, the old process ends after it, the next call is a new one", async () => {
    const { pid } = await stats();
    const running = callServerToolRaw("fx", "sleep", { ms: 400 }, who);
    await new Promise((r) => setTimeout(r, 100));
    await addMcpServer({ ...SERVER, env: { FIXTURE_062: "changed" } });
    expect(alive(pid), "a call that was running finishes against the server it started on").toBe(true);
    expect((await running).failure).toBeUndefined();
    await gone(pid);
    expect((await stats()).pid).not.toBe(pid);
  });

  test("only its description changed: the same process", async () => {
    const { pid } = await stats();
    await addMcpServer({ ...SERVER, description: "now described" });
    expect((await stats()).pid).toBe(pid);
  });

  test("removed: the next call is refused no-such-server, and the process ends", async () => {
    const { pid } = await stats();
    await removeMcpServer("fx");
    const out = await callServerToolRaw("fx", "stats", {}, who);
    expect(out.failure).toEqual({ kind: "no-such-server", server: "fx" });
    await gone(pid);
  });

  test("mcp-servers.json written by someone else (another process, a hand edit): the next call is a new process", async () => {
    const { pid } = await stats();
    await writeFileAtomic(path.join(env.dir, "mcp-servers.json"), JSON.stringify([{ ...SERVER, env: { FIXTURE_062: "by-hand" } }]));
    expect((await stats()).pid).not.toBe(pid);
    await gone(pid);
  });

  test("the process dies mid-call: server-exited with its code; the next call starts it again", async () => {
    const { pid } = await stats();
    const out = await callServerToolRaw("fx", "crash", {}, who);
    expect(out.failure).toEqual({ kind: "server-exited", server: "fx", tool: "crash", code: 3, signal: null });
    expect(out.error).toContain('MCP server "fx" exited (code 3) while "crash" was running');
    expect((await stats()).pid).not.toBe(pid);
  });
});

test("one pool per process: two instances of the sessions module share one server process", async () => {
  const other = freshModule<typeof import("../../src/lib/mcp/sessions")>(require.resolve("../../src/lib/mcp/sessions"));
  const a = await openSession(SERVER);
  const b = await other.openSession(SERVER);
  try {
    const pidOf = async (s: typeof a) => Number(((await s.client.callTool({ name: "pid", arguments: {} })).content as { text: string }[])[0].text);
    expect(await pidOf(b)).toBe(await pidOf(a));
  } finally {
    await a.release();
    await b.release();
  }
});

test("a connect that times out leaves no process behind (A-4)", async () => {
  _setStdioConnectTimeoutMsForTests(300);
  const before = new Set(_inFlightPidsForTests());
  const mute: McpServerConfig = { name: "mute", transport: "stdio", command: process.execPath, args: [FIXTURE, "mute"] };
  writeFileSync(path.join(env.dir, "mcp-servers.json"), JSON.stringify([mute]));
  await setAgentCapabilities(who.agentId, { mcp: ["mute"] });
  const out = await callServerToolRaw("mute", "stats", {}, who);
  expect(out.failure?.kind).toBe("connect");
  expect(out.error).toContain("timed out after 300ms");
  const started = _inFlightPidsForTests().filter((p) => !before.has(p));
  for (const pid of started) await gone(pid);
  await expect.poll(() => _inFlightPidsForTests().filter((p) => !before.has(p)), { timeout: 8000 }).toEqual([]);
});
