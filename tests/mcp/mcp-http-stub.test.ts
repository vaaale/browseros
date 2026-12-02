// The loopback MCP stub the 062 call-policy tests drive (tests/mcp/_mcp-http-stub.ts)
// does what they rely on: a structured echo, an in-band tool error, progress
// notifications, a call that never answers, and a record of every message.
// Driven with the SDK's own client — a stub that lies would make every test
// built on it lie with it.
//
//   npm run test:unit -- tests/mcp/mcp-http-stub.test.ts

import { test, expect } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startMcpHttpStub, type McpHttpStub } from "./_mcp-http-stub";

let stub: McpHttpStub;
let client: Client;
test.beforeEach(async () => {
  stub = await startMcpHttpStub();
  client = new Client({ name: "stub-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(stub.endpoint)));
});
test.afterEach(async () => {
  await client.close();
  await stub.close();
});

test("echo answers structuredContent; fails answers isError; both are recorded as tools/call", async () => {
  expect(await client.callTool({ name: "echo", arguments: { text: "hi" } })).toMatchObject({ structuredContent: { echoed: "hi" } });
  expect(await client.callTool({ name: "fails", arguments: {} })).toMatchObject({ isError: true });
  expect(stub.calls()).toEqual(["echo", "fails"]);
});

test("slow reports progress every 50 ms; a stop is recorded as notifications/cancelled", async () => {
  const progress: number[] = [];
  const done = await client.callTool({ name: "slow", arguments: { ms: 150 } }, undefined, { onprogress: (p) => progress.push(p.progress) });
  expect(done).toMatchObject({ content: [{ text: "slept 150" }] });
  expect(progress).toEqual([1, 2, 3]);

  const stop = new AbortController();
  const stalled = client.callTool({ name: "stall", arguments: {} }, undefined, { signal: stop.signal });
  await new Promise((r) => setTimeout(r, 100));
  stop.abort();
  await expect(stalled).rejects.toThrow();
  await expect.poll(() => stub.count("notifications/cancelled")).toBe(1);
});

test("setEchoRequired changes echo's schema for the next listing", async () => {
  stub.setEchoRequired(["extra"]);
  const { tools } = await client.listTools();
  expect((tools.find((t) => t.name === "echo")!.inputSchema as { required?: string[] }).required).toEqual(["text", "extra"]);
});
