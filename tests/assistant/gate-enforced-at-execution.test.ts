// A tool the agent is not offered does not run, even when the model names it
// (spec 057 Q-3, FR-017; design §3.9; §8 row 25).
//
//   npm run test:unit -- tests/assistant/gate-enforced-at-execution.test.ts
//
// The gate decided what the model was SHOWN (visibleTools), and nothing
// checked what it then CALLED: executeCall looked the name up in the whole
// tool registry and ran it. A model that named a tool from its training, from
// an older transcript or from a prompt — file_write for an agent granted only
// file_read, find_tools for an agent whose discovery is off, a deferred tool
// before anything revealed it — got it executed. The answer is the in-band
// `Error: <tool>: not available to this agent`, and the unknown-tool hint
// "use find_tools" is given only to an agent that has find_tools.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { startAssistantRun } from "../../src/lib/assistant/start-run";
import { runManager } from "../../src/lib/assistant/run-manager";

let env: ReturnType<typeof useTestDataDir>;
let previousScripted: string | undefined;
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("gate-enforced");
  previousScripted = process.env.BOS_E2E_SCRIPTED;
  process.env.BOS_E2E_SCRIPTED = "1";
});
test.afterEach(async () => {
  if (previousScripted === undefined) delete process.env.BOS_E2E_SCRIPTED;
  else process.env.BOS_E2E_SCRIPTED = previousScripted;
  await env.cleanup();
});

async function agent(frontmatter: string): Promise<string> {
  const id = `gate-agent-${++seq}`;
  const dir = path.join(env.dir, "agents", id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "AGENT.md"), `---\nname: ${id}\ndescription: fixture\n${frontmatter}\n---\nYou are a fixture.\n`);
  await fs.writeFile(path.join(dir, ".capabilities-migrated"), "1");
  return id;
}

/** One scripted turn calling `tool` with `args`; the tool's in-band result. */
async function call(agentId: string, tool: string, args: Record<string, unknown>): Promise<string> {
  const script = { turns: [{ text: "calling", tools: [{ name: tool, args }] }, { text: "done" }] };
  const { run } = await startAssistantRun({ conversationId: `c-gate-${seq}`, agentId, message: `@@e2e ${JSON.stringify(script)}` });
  await run.done;
  const result = run.events.find((e) => e.type === "tool_result") as { result: string } | undefined;
  return result?.result ?? "(no tool result)";
}

test("a server tool outside the agent's allow-list is refused, and never runs", async () => {
  const id = await agent("tools: [file_read]");
  const result = await call(id, "file_write", { path: "/Documents/should-not-exist.txt", content: "x" });
  expect(result).toBe("Error: file_write: not available to this agent");
  await expect(fs.access(path.join(env.dir, "vfs", "Documents", "should-not-exist.txt"))).rejects.toThrow();
});

test("find_tools is refused for an agent whose discovery is off", async () => {
  const id = await agent("discovery: false\ntools: [file_read]");
  expect(await call(id, "find_tools", { query: "write a file" })).toBe("Error: find_tools: not available to this agent");
});

test("a deferred tool is refused until something revealed it", async () => {
  const id = await agent("tools: [file_read, file_write]\ndeferredTools: [file_write]");
  const result = await call(id, "file_write", { path: "/Documents/deferred.txt", content: "x" });
  expect(result).toBe("Error: file_write: not available to this agent");
  await expect(fs.access(path.join(env.dir, "vfs", "Documents", "deferred.txt"))).rejects.toThrow();
});

test("an offered tool runs", async () => {
  const id = await agent("tools: [file_write]");
  const result = await call(id, "file_write", { path: "/Documents/allowed.txt", content: "x" });
  expect(result).not.toMatch(/^Error:/);
  expect(await fs.readFile(path.join(env.dir, "vfs", "Documents", "allowed.txt"), "utf8")).toBe("x");
});

test("the unknown-tool hint points at find_tools only for an agent that has it", async () => {
  const open = await agent("tools: [file_read]");
  expect(await call(open, "no_such_tool", {})).toBe("Error: no_such_tool: unknown tool — use find_tools to discover available tools");
  const closed = await agent("discovery: false\ntools: [file_read]");
  expect(await call(closed, "no_such_tool", {})).toBe("Error: no_such_tool: unknown tool");
});

// ── A refused call is never sent to a browser ────────────────────────────────
//
// e2e/013-ui-preview-catalog passed four runs in six with the transcript
// saying, every time:
//
//   ui_preview_open      → Error: ui_preview_open: not available to this agent
//   ui_preview_generate  → Error: ui_preview_generate: unknown tool
//
// — and the mockup on screen anyway. The loop announced every call of a batch
// BEFORE executeCall's checks, with
//
//   execution: deps.tools[call.name]?.execution ?? "frontend",
//
// so a refused frontend tool, and any name the server did not know, went out
// as `tool_call … execution: "frontend"` — the one thing an attached browser
// dispatches on (run-client.ts). The gate refused the call in the transcript
// and the user's browser ran it.

/** The `tool_call` events the run announced, by name → execution. */
async function announced(agentId: string, tools: { name: string; args?: Record<string, unknown> }[]): Promise<{ execution: Record<string, string>; results: string[] }> {
  const script = { turns: [{ text: "calling", tools: tools.map((t) => ({ name: t.name, args: t.args ?? {} })) }, { text: "done" }] };
  const { run } = await startAssistantRun({ conversationId: `c-gate-${++seq}`, agentId, message: `@@e2e ${JSON.stringify(script)}` });
  await run.done;
  const execution: Record<string, string> = {};
  for (const e of run.events) if (e.type === "tool_call") execution[(e as { name: string }).name] = (e as { execution: string }).execution;
  return { execution, results: run.events.filter((e) => e.type === "tool_result").map((e) => (e as { result: string }).result) };
}

test("a frontend tool outside the allow-list is refused, and no browser is asked to run it", async () => {
  const id = await agent("tools: [file_read]");
  const { execution, results } = await announced(id, [{ name: "bos_wallpaper_set", args: { url: "x" } }]);
  expect(results).toEqual(["Error: bos_wallpaper_set: not available to this agent"]);
  expect(execution.bos_wallpaper_set).not.toBe("frontend");
});

test("a tool the server does not know is refused, and no browser is asked to run it", async () => {
  const id = await agent("tools: [file_read]");
  const { execution, results } = await announced(id, [{ name: "ui_preview_generate", args: { description: "x" } }]);
  expect(results[0]).toMatch(/^Error: ui_preview_generate: unknown tool/);
  expect(execution.ui_preview_generate).not.toBe("frontend");
});

test("an offered frontend tool is still sent to the browser, and the browser's answer is its result", async () => {
  const id = await agent("tools: [bos_wallpaper_set]");
  const script = { turns: [{ text: "calling", tools: [{ name: "bos_wallpaper_set", args: { url: "x" } }] }, { text: "done" }] };
  const { run } = await startAssistantRun({ conversationId: `c-gate-${++seq}`, agentId: id, message: `@@e2e ${JSON.stringify(script)}` });
  await expect.poll(() => run.events.some((e) => e.type === "tool_call")).toBe(true);
  const call = run.events.find((e) => e.type === "tool_call") as { callId: string; execution: string };
  expect(call.execution).toBe("frontend");
  expect(runManager().submitToolResult(run, call.callId, "wallpaper set by the browser")).toBe(true);
  await run.done;
  expect(run.events.filter((e) => e.type === "tool_result").map((e) => (e as { result: string }).result)).toEqual(["wallpaper set by the browser"]);
});
