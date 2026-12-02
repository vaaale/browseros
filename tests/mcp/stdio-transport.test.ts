// MCP stdio servers run through the process helper (spec 058, design §3.7,
// §8 row 15).
//
//   npm run test:unit -- tests/mcp/stdio-transport.test.ts
//
// The SDK's StdioClientTransport spawns with cross-spawn from inside
// node_modules — from BOS's server, at the full fork cost — and its send()
// waits for 'drain' only, which never comes on a destroyed stream: through a
// helper that died, a request would hang forever. BosStdioClientTransport is
// the SDK's transport on start(), with send() settled by the write callback.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import path from "node:path";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { connectMcpClient } from "../../src/lib/mcp/client";
import { BosStdioClientTransport } from "../../src/lib/mcp/stdio-transport";
import { _helperPidForTests, _inFlightPidsForTests } from "../../src/lib/process";
import { alive } from "../process/_fixture";

const FIXTURE = path.join(__dirname, "_stdio-fixture-server.mjs");

function textOf(result: unknown): string {
  return ((result as { content: { text: string }[] }).content[0]?.text) ?? "";
}

test("a stdio server's tools work, and the server runs under the process helper", async () => {
  const client = await connectMcpClient({ name: "fixture", transport: "stdio", command: process.execPath, args: [FIXTURE] } as never);
  try {
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(["crash", "echo", "env", "pid", "sleep", "stats"]);
    expect(textOf(await client.callTool({ name: "echo", arguments: { value: "hi" } }))).toBe("hi");
    const pid = Number(textOf(await client.callTool({ name: "pid", arguments: {} })));
    expect(_inFlightPidsForTests()).toContain(pid);
  } finally {
    await client.close();
  }
});

test("the server's environment is the SDK default plus its config — nothing else of the server's", async () => {
  process.env.BOS_058_NOT_FOR_MCP = "secret";
  try {
    const client = await connectMcpClient({ name: "fixture", transport: "stdio", command: process.execPath, args: [FIXTURE], env: { FIXTURE_058: "1" } } as never);
    try {
      const keys = JSON.parse(textOf(await client.callTool({ name: "env", arguments: {} }))) as string[];
      expect(keys).toContain("FIXTURE_058");
      expect(keys).not.toContain("BOS_058_NOT_FOR_MCP");
      // NODE_V8_COVERAGE is Node's, not the server's: child_process re-adds it
      // to every child's environment, an explicit one included, so that c8
      // sees the children. Under `npm run test:coverage` it is always there.
      const node = process.env.NODE_V8_COVERAGE ? ["NODE_V8_COVERAGE"] : [];
      const allowed = new Set([...Object.keys(getDefaultEnvironment()), "FIXTURE_058", ...node]);
      expect(keys.filter((k) => !allowed.has(k))).toEqual([]);
    } finally {
      await client.close();
    }
  } finally {
    delete process.env.BOS_058_NOT_FOR_MCP;
  }
});

test("close() ends a server that ignores EOF and SIGTERM: SIGKILL after ~4 s", async () => {
  test.setTimeout(30_000);
  const client = await connectMcpClient({ name: "stubborn", transport: "stdio", command: process.execPath, args: [FIXTURE, "stubborn"] } as never);
  const pid = Number(textOf(await client.callTool({ name: "pid", arguments: {} })));
  const startedAt = Date.now();
  await client.close();
  const took = Date.now() - startedAt;
  expect(took).toBeGreaterThanOrEqual(3_500);
  expect(took).toBeLessThan(8_000);
  const deadline = Date.now() + 2_000;
  while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  expect(alive(pid), "the server is gone").toBe(false);
});

test("a send in flight when the helper dies rejects instead of hanging", async () => {
  const transport = new BosStdioClientTransport({ command: process.execPath, args: [FIXTURE] });
  const errors: Error[] = [];
  transport.onerror = (err) => errors.push(err);
  await transport.start();
  // Larger than any pipe or socket buffer, so the write is still in flight
  // when the helper dies. A small message can be handed to the kernel whole
  // before the kill below — its write then succeeds, and the "in flight"
  // premise was false (the suite saw that under load, 2026-11-15).
  const sending = transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(8 * 1024 * 1024) } });
  process.kill(_helperPidForTests()!, "SIGKILL");
  await expect(sending).rejects.toThrow();
  await transport.close();
});
