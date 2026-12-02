// The MCP management tools hand the model no server's credentials.
//
// Reproduction: `mcp_server_list` answered `JSON.stringify(allowedServers(…))`
// — every allowed server's FULL config — and `mcp_server_add` /
// `mcp_server_remove` answered every configured server's full config:
//
//     async (_input, ctx) => JSON.stringify(await allowedServers(asCaller(ctx))),
//     return `Connected. Servers: ${JSON.stringify(servers)}`;
//
// So a bearer token (`apiKey`), a `Private-Token` header or a stdio server's
// `env` secret went into the model's context and was saved in the chat
// transcript with the tool result. An item's `sdk.mcp.servers()` already
// answers only `{ name, description, transport }` (062 ADR-4); the agent's
// tools answer the same, from the same function.
//
// Driven through the registered tools (`assistantTools()`), against the real
// MCP store and a real agent in a sandboxed data dir.
//
//   npm run test:unit -- tests/assistant/mcp-tools-no-credentials.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { assistantTools } from "../../src/lib/assistant/registry";
import { addMcpServer } from "../../src/lib/mcp/store";
import { createSubAgent, setAgentCapabilities } from "../../src/lib/agent/subagents/store";
import type { ToolContext, ToolExecuteResult } from "../../src/lib/assistant/tools";

const SECRETS = ["sk-fixture-bearer-0001", "glpat-fixture-header-0002", "fixture-env-secret-0003"];

let env: ReturnType<typeof useTestDataDir>;
let agentId: string;

test.beforeEach(async () => {
  env = useTestDataDir("mcp-no-credentials");
  await addMcpServer({ name: "with-key", description: "bearer server", transport: "http", endpoint: "http://127.0.0.1:45201/mcp", apiKey: SECRETS[0] });
  await addMcpServer({ name: "with-header", transport: "sse", endpoint: "http://127.0.0.1:45202/sse", headers: { "Private-Token": SECRETS[1] } });
  await addMcpServer({ name: "with-env", description: "stdio server", transport: "stdio", command: "node", args: ["server.js"], env: { API_TOKEN: SECRETS[2] } });
  const agent = await createSubAgent({ name: "Mcp Fixture Agent", description: "", systemPrompt: "x", tools: [] });
  await setAgentCapabilities(agent.id, { mcp: ["with-key", "with-header", "with-env"] });
  agentId = agent.id;
});
test.afterEach(async () => {
  await env.cleanup();
});

async function run(name: string, input: Record<string, unknown>): Promise<string> {
  const tool = assistantTools()[name];
  const out = await tool.execute!(input, { agentId, runId: "r-mcp-no-credentials", conversationId: "c" } as unknown as ToolContext);
  return typeof out === "string" ? out : (out as ToolExecuteResult).text;
}

function expectNoSecret(text: string): void {
  for (const s of SECRETS) expect(text, `a credential reached the model: ${s}`).not.toContain(s);
  for (const field of ["apiKey", "headers", "env", "endpoint", "command", "args"]) expect(text).not.toContain(`"${field}"`);
}

test("mcp_server_list answers name, description and transport — never a credential", async () => {
  const out = await run("mcp_server_list", {});
  expectNoSecret(out);
  expect(JSON.parse(out)).toEqual([
    { name: "with-key", description: "bearer server", transport: "http" },
    { name: "with-header", transport: "sse" },
    { name: "with-env", description: "stdio server", transport: "stdio" },
  ]);
});

test("mcp_server_add answers the servers without their credentials — its own included", async () => {
  const out = await run("mcp_server_add", { name: "added", endpoint: "http://127.0.0.1:45203/mcp", apiKey: "sk-fixture-added-0004" });
  expectNoSecret(out);
  expect(out).not.toContain("sk-fixture-added-0004");
  expect(out).toContain('"name":"added"');
});

test("mcp_server_remove answers the remaining servers without their credentials", async () => {
  const out = await run("mcp_server_remove", { name: "with-env" });
  expectNoSecret(out);
  expect(out).toContain('"name":"with-key"');
  expect(out).not.toContain('"name":"with-env"');
});
