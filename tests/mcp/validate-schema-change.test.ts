// A server whose tool's input schema changed is validated against the NEW
// schema (062 A-5).
//
//   npm run test:unit -- tests/mcp/validate-schema-change.test.ts
//
// validate.ts cached the compiled validator by `server.tool` for the life of
// the process:
//
//     const key = cacheKey(server, tool);   // `${server}.${tool}`
//     let validate = schemaCache.get(key);
//
// so after a server added a required field, BOS went on validating against the
// old schema until it restarted — and sent the server arguments it then
// refused, instead of telling the caller which field was missing.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { startMcpHttpStub, type McpHttpStub } from "./_mcp-http-stub";
import { callServerToolRaw } from "../../src/lib/mcp/gateway";
import { createSubAgent, setAgentCapabilities } from "../../src/lib/agent/subagents/store";

let env: ReturnType<typeof useTestDataDir>;
let stub: McpHttpStub;
test.beforeEach(async () => {
  env = useTestDataDir("validate-schema-change");
  // Its own server name: the validator cache is per process, so a name another
  // test file also uses would share its entry.
  stub = await startMcpHttpStub("schema-change");
  writeFileSync(join(env.dir, "mcp-servers.json"), JSON.stringify([{ name: "schema-change", transport: "http", endpoint: stub.endpoint }]));
});
test.afterEach(async () => {
  await stub.close();
  await env.cleanup();
});

test("after the server adds a required field, a call without it is refused by BOS, naming it — not sent", async () => {
  const who = { agentId: (await createSubAgent({ name: `Schema ${process.pid}`, description: "fixture", systemPrompt: "fixture", tools: [] })).id, caller: "test" };
  // 072: an agent reaches only the MCP servers its list names.
  await setAgentCapabilities(who.agentId, { mcp: ["schema-change"] });
  expect((await callServerToolRaw("schema-change", "echo", { text: "a" }, who)).failure).toBeUndefined();

  stub.setEchoRequired(["extra"]);
  const out = await callServerToolRaw("schema-change", "echo", { text: "a" }, who);

  expect(out.failure?.kind).toBe("invalid-arguments");
  expect(out.error).toContain("extra");
  expect(stub.calls()).toEqual(["echo"]);
});
