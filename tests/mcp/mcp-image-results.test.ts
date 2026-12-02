import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { useTestDataDir } from "../services/_test-env";
import { createSubAgent, setAgentCapabilities } from "../../src/lib/agent/subagents/store";
import { callServerTool } from "../../src/lib/mcp/gateway";

// An MCP tool that returns an IMAGE must reach the model as an image, not as
// base64 text.
//
// REPRODUCTION, before the fix: `extractText()` (src/lib/mcp/client.ts) kept
// only text content —
//
//     const text = r.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
//     if (text) return text;
//     …
//     return JSON.stringify(result);
//
// — so an image-only result produced no text and fell through to
// `JSON.stringify(result)`: the whole base64 payload went into the model's
// context AS A STRING. The model cannot see such an image, and a single
// screenshot costs 15-25k tokens. With a text item alongside, the image was
// dropped outright and silently.
//
// Observed in production (c-mupoih5bb8bz, "Generate nude image with ComfyUI"):
// the agent generated an image through comfy-mcp, could not get it into the
// chat, and fell back to emitting markdown URLs pointing at a LAN host — three
// different ones, none of which could work. BOS already carries images on a
// tool result (`Attachment` in src/lib/assistant/messages.ts, wired through
// agent-loop.ts:442 and model-turn.ts); the MCP path was the one producer that
// could never make one.
//
//     npm run test:unit -- tests/mcp/mcp-image-results.test.ts

// The caller: an agent this test creates, with no MCP list — BOS's own
// reading of which is "every server". It used to be an id NO agent had, which
// the gateway also let reach every server (062 A-2); that is refused now.
const WHO = { agentId: "", caller: "test" };

// A 1x1 PNG. Distinctive enough that asserting its absence from the model-facing
// text is meaningful.
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const CAPTION = "Rendered 1 image (896x1184).";

async function startMcpServer(): Promise<{ endpoint: string; close: () => Promise<void> }> {
  const http = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const mcp = new McpServer({ name: "imagery", version: "1.0.0" });
        // Image only — what an image-generation tool returns.
        mcp.registerTool(
          "render",
          { title: "Render", description: "Generate an image.", inputSchema: {} },
          async () => ({ content: [{ type: "image" as const, data: PNG_B64, mimeType: "image/png" }] }),
        );
        // Text + image — what a screenshot tool typically returns.
        mcp.registerTool(
          "render-with-caption",
          { title: "Render with caption", description: "Generate an image and describe it.", inputSchema: {} },
          async () => ({
            content: [
              { type: "text" as const, text: CAPTION },
              { type: "image" as const, data: PNG_B64, mimeType: "image/png" },
            ],
          }),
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

test.describe("an MCP image result becomes an attachment, not base64 text", () => {
  let server: Awaited<ReturnType<typeof startMcpServer>>;
  let env: ReturnType<typeof useTestDataDir>;

  test.beforeEach(async () => {
    server = await startMcpServer();
    env = useTestDataDir("mcp-image-results");
    WHO.agentId = (await createSubAgent({ name: `mcp-image-results caller ${process.pid}`, description: "fixture", systemPrompt: "fixture", tools: [] })).id;
    // 072: an agent reaches only the MCP servers its list names.
    await setAgentCapabilities(WHO.agentId, { mcp: ["imagery"] });
    writeFileSync(
      join(env.dir, "mcp-servers.json"),
      JSON.stringify([{ name: "imagery", transport: "http", endpoint: server.endpoint }]),
    );
  });

  test.afterEach(async () => {
    await env.cleanup();
    await server.close();
  });

  test("an image-only result yields an image attachment", async () => {
    const res = await callServerTool("imagery", "render", {}, WHO);
    expect(res.error).toBeUndefined();
    expect(res.attachments, "the image must survive as an attachment").toHaveLength(1);
    expect(res.attachments![0]).toMatchObject({
      type: "image",
      mimeType: "image/png",
      data: PNG_B64,
    });
  });

  test("the base64 never lands in the model-facing text", async () => {
    // This is the regression that costs 15-25k tokens per image and shows the
    // model a wall of characters it cannot decode.
    const res = await callServerTool("imagery", "render", {}, WHO);
    expect(res.result ?? "").not.toContain(PNG_B64);
  });

  test("an image-only result still describes itself to the model", async () => {
    // The model has to know a tool call succeeded and produced something, even
    // though the bytes travel out-of-band. An empty string reads as a no-op.
    const res = await callServerTool("imagery", "render", {}, WHO);
    expect((res.result ?? "").trim().length, "the model needs a textual result").toBeGreaterThan(0);
  });

  test("text alongside an image is preserved, and the image is not dropped", async () => {
    const res = await callServerTool("imagery", "render-with-caption", {}, WHO);
    expect(res.error).toBeUndefined();
    expect(res.result).toContain(CAPTION);
    expect(res.result ?? "").not.toContain(PNG_B64);
    expect(res.attachments, "a captioned image must not lose its image").toHaveLength(1);
    expect(res.attachments![0].data).toBe(PNG_B64);
  });
});
