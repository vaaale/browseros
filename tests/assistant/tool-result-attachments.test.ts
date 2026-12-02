// A tool-returned image has to survive THREE boundaries, and the suite that
// only asserts the first one proves almost nothing:
//
//   1. tool result  → Attachment              (tests/mcp/mcp-image-results.test.ts)
//   2. Attachment   → bytes on disk           (here)
//   3. disk         → the next model turn      (here, by reloading the file)
//
// Boundary 3 is where a fixture that installs and asserts in the same breath
// goes blind: the in-memory message carries `data`, so every assertion passes
// while the PERSISTED message may carry nothing at all. This file writes the
// conversation, reads it back through the loader the agent loop actually uses,
// and checks the image is still there.
//
// It also pins the size contract. Before this change the only way an image
// could reach the model was inline base64 on the message, which `saveMessages`
// then wrote into /Documents/Chats/<id>.json verbatim — a 1.7 MB PNG becomes
// ~2.3 MB of base64, re-parsed on every conversation open and re-sent on every
// subsequent turn. `video_keyframes` does exactly this today.
//
//   npm run test:unit -- tests/assistant/tool-result-attachments.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { useTestDataDir } from "../services/_test-env";
import { assistantTools } from "../../src/lib/assistant/registry";
import type { ToolContext, ToolExecuteResult } from "../../src/lib/assistant/tools";
import type { ChatMessage } from "../../src/lib/assistant/messages";
import {
  loadConversationMessages,
  saveConversationMessages,
} from "../../src/lib/assistant/conversation-store";
import * as vfs from "../../src/os/vfs";
import { createSubAgent, setAgentCapabilities } from "../../src/lib/agent/subagents/store";

// The calling agent, created per test: an id no agent has is refused by the
// gateway (062 A-2) — it used to be allowed every server.
let AGENT = "";
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function ctx(conversationId: string): ToolContext {
  return {
    signal: new AbortController().signal,
    conversationId,
    agentId: AGENT,
    runId: "attachment-run",
    onEvent: () => undefined,
    elicit: async () => "",
    delegationDepth: 0,
  };
}

async function startMcpServer(): Promise<{ endpoint: string; close: () => Promise<void> }> {
  const http = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const mcp = new McpServer({ name: "imagery", version: "1.0.0" });
        mcp.registerTool(
          "render",
          { title: "Render", description: "Generate an image.", inputSchema: {} },
          async () => ({ content: [{ type: "image" as const, data: PNG_B64, mimeType: "image/png" }] }),
        );
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
        await transport.handleRequest(req, res, body);
      })();
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as { port: number }).port;
  return {
    endpoint: `http://127.0.0.1:${port}/mcp`,
    close: () => new Promise<void>((resolve) => (http as Server).close(() => resolve())),
  };
}

/** Call `mcp_tool_call` the way agent-loop.ts does: through the registry, with
 *  a real ToolContext, and read whatever shape execute() chose to return. */
async function callRenderTool(conversationId: string): Promise<ToolExecuteResult> {
  const tool = assistantTools().mcp_tool_call;
  expect(tool, "mcp_tool_call must be in the registry").toBeTruthy();
  const out = await tool.execute!(
    { server: "imagery", tool: "render", args: "{}" },
    ctx(conversationId),
  );
  expect(typeof out, "a tool returning an image must return a ToolExecuteResult, not a bare string").not.toBe(
    "string",
  );
  return out as ToolExecuteResult;
}

test.describe("a tool-returned image is persisted once and survives a reload", () => {
  let server: Awaited<ReturnType<typeof startMcpServer>>;
  let env: ReturnType<typeof useTestDataDir>;

  test.beforeEach(async () => {
    server = await startMcpServer();
    env = useTestDataDir("tool-result-attachments");
    AGENT = (await createSubAgent({ name: `attachments caller ${process.pid}`, description: "fixture", systemPrompt: "fixture", tools: [] })).id;
    // 072: an agent reaches only the MCP servers its list names.
    await setAgentCapabilities(AGENT, { mcp: ["imagery"] });
    writeFileSync(
      join(env.dir, "mcp-servers.json"),
      JSON.stringify([{ name: "imagery", transport: "http", endpoint: server.endpoint }]),
    );
  });

  test.afterEach(async () => {
    await env.cleanup();
    await server.close();
  });

  test("the bytes land in the VFS and the attachment names where", async () => {
    const out = await callRenderTool("c-attach-1");
    expect(out.attachments).toHaveLength(1);
    const a = out.attachments![0];
    expect(a.vfsPath, "the attachment must record where its bytes live").toBeTruthy();

    const onDisk = await vfs.readBuffer(a.vfsPath!);
    expect(onDisk.toString("base64")).toBe(PNG_B64);
  });

  test("the same image twice is stored once (content-addressed)", async () => {
    // Otherwise a conversation that re-renders the same output accumulates a
    // copy of the bytes per call, forever.
    const first = await callRenderTool("c-attach-2");
    const second = await callRenderTool("c-attach-2");
    expect(second.attachments![0].vfsPath).toBe(first.attachments![0].vfsPath);
  });

  test("the persisted transcript carries the path, NOT the base64", async () => {
    const out = await callRenderTool("c-attach-3");
    const toolMessage: ChatMessage = {
      id: "m-tool-1",
      role: "tool",
      content: out.text,
      toolCallId: "call-1",
      attachments: out.attachments,
    };
    await saveConversationMessages("c-attach-3", AGENT, [
      { id: "m-user-1", role: "user", content: "render it" },
      toolMessage,
    ]);

    const raw = readFileSync(join(env.dir, "vfs", "Documents", "Chats", "c-attach-3.json"), "utf8");
    expect(raw, "the image bytes must not be inlined into the transcript").not.toContain(PNG_B64);
    expect(raw).toContain(out.attachments![0].vfsPath!);
  });

  test("reloading rehydrates the image so the next model turn still sees it", async () => {
    // The boundary that matters: model-turn.ts reads `a.data` to build the
    // provider's image block. If the loader hands back an attachment with only
    // a path, the model silently stops seeing an image it saw a turn ago.
    const out = await callRenderTool("c-attach-4");
    await saveConversationMessages("c-attach-4", AGENT, [
      { id: "m-user-1", role: "user", content: "render it" },
      { id: "m-tool-1", role: "tool", content: out.text, toolCallId: "call-1", attachments: out.attachments },
      { id: "m-asst-1", role: "assistant", content: "Here it is." },
    ]);

    const reloaded = await loadConversationMessages("c-attach-4");
    const toolMsg = reloaded.find((m) => m.role === "tool");
    expect(toolMsg?.attachments).toHaveLength(1);
    expect(toolMsg!.attachments![0].data, "the model's image block needs the bytes back").toBe(PNG_B64);
  });

  test("a transcript written before this change still loads", async () => {
    // data/ is shared across versions: an attachment persisted as inline base64
    // with no vfsPath must keep working, not throw and not come back empty.
    await saveConversationMessages("c-attach-5", AGENT, [
      { id: "m-user-1", role: "user", content: "look" },
      {
        id: "m-tool-1",
        role: "tool",
        content: "an image",
        toolCallId: "call-1",
        attachments: [{ type: "image", mimeType: "image/png", data: PNG_B64 }],
      },
      { id: "m-asst-1", role: "assistant", content: "ok" },
    ]);

    const reloaded = await loadConversationMessages("c-attach-5");
    const toolMsg = reloaded.find((m) => m.role === "tool");
    expect(toolMsg!.attachments![0].data).toBe(PNG_B64);
  });
});
