import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { useTestDataDir } from "../services/_test-env";
import { createSubAgent, setAgentCapabilities } from "../../src/lib/agent/subagents/store";
import { callServerTool, callServerToolRaw, readServerResource } from "../../src/lib/mcp/gateway";

// MCP Apps (SEP-1865): a tool does NOT embed its UI in the tool result. It
// declares `_meta.ui.resourceUri` pointing at a `ui://…` resource, and the HOST
// is expected to fetch that resource with `resources/read` and render it.
//
// REPRODUCTION, before the fix: BOS implemented only the older inline mcp-ui
// convention. `extractText()` scanned the tool result for an embedded resource:
//
//     for (const item of r.content) {
//       if (item?.type === "resource" && item.resource) { … }
//     }
//
// An MCP Apps tool result has no such item — just text — so the card rendered
// JSON and `resources/read` was never sent. `readResource` appeared NOWHERE in
// src/. The declaration was also dropped one hop earlier: toolsForServer()
// mapped tool defs to {server, name, description, schema}, discarding `_meta`.
//
// Observed against a real server (Norwegian Police Incidents): tools/list
// advertised `_meta.ui.resourceUri = "ui://police-incidents/dashboard.html"`,
// resources/list advertised that resource as `text/html;profile=mcp-app`, and
// BOS never asked for it.
//
// This file pins the host half of the contract end to end, through the gateway
// the product actually calls — not through extractText(), which the agent never
// reaches directly.
//
//     npm run test:unit -- tests/mcp/mcp-apps-ui.test.ts

// The caller: an agent this test creates, with no MCP list — BOS's own
// reading of which is "every server". It used to be an id NO agent had, which
// the gateway also let reach every server (062 A-2); that is refused now.
const WHO = { agentId: "", caller: "test" };

const UI_URI = "ui://demo/board.html";
const UI_HTML = "<!doctype html><title>Board</title><h1>hello from the app</h1>";
const TOOL_TEXT = "2 rows on the board.";
// An MCP Apps tool returns a summary for the model in `content` and the data
// itself in `structuredContent` (that is what declaring an outputSchema is for).
// The app reads the latter, so the host has to carry BOTH across.
const STRUCTURED = { rows: [{ id: "1", label: "first" }, { id: "2", label: "second" }], count: 2 };

/** A real MCP server on loopback speaking streamable HTTP. Loopback egress is
 *  deliberately open to the unit suite (tests/_no-external-network.cjs) so this
 *  drives the actual SDK transport rather than a hand-rolled fake — the bug
 *  lived in which JSON-RPC calls BOS does and does not send. */
async function startMcpServer(): Promise<{
  endpoint: string;
  close: () => Promise<void>;
  reads: string[];
  clientCaps: Record<string, unknown>[];
}> {
  const reads: string[] = [];
  const clientCaps: Record<string, unknown>[] = [];
  const http = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const mcp = new McpServer({ name: "demo", version: "1.0.0" });
        mcp.registerTool(
          "show-board",
          {
            title: "Show Board",
            description: "Returns board rows and renders a dashboard.",
            inputSchema: {},
            // The MCP Apps declaration. `registerAppTool` in
            // @modelcontextprotocol/ext-apps mirrors this to the deprecated
            // "ui/resourceUri" key; both forms must be understood.
            _meta: { ui: { resourceUri: UI_URI }, "ui/resourceUri": UI_URI },
          },
          async () => ({
            content: [{ type: "text" as const, text: TOOL_TEXT }],
            structuredContent: STRUCTURED,
          }),
        );
        mcp.registerResource(
          "Demo Board",
          UI_URI,
          { mimeType: "text/html;profile=mcp-app" },
          async () => {
            reads.push(UI_URI);
            return {
              contents: [
                {
                  uri: UI_URI,
                  mimeType: "text/html;profile=mcp-app",
                  text: UI_HTML,
                  _meta: { ui: { prefersBorder: false } },
                },
              ],
            };
          },
        );
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
        // Captured off the wire rather than via server.getClientCapabilities():
        // this transport is stateless (a fresh McpServer per HTTP request), so
        // only the instance that handled `initialize` ever saw them, and its
        // accessor still reads undefined inside `oninitialized`. What BOS puts
        // on the wire is the contract anyway.
        if (body?.method === "initialize") clientCaps.push(body.params?.capabilities ?? {});
        await transport.handleRequest(req, res, body);
      })();
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as { port: number }).port;
  return {
    endpoint: `http://127.0.0.1:${port}/mcp`,
    reads,
    clientCaps,
    close: () => new Promise<void>((resolve) => (http as Server).close(() => resolve())),
  };
}

test.describe("MCP Apps: the host fetches the declared ui:// resource", () => {
  let server: Awaited<ReturnType<typeof startMcpServer>>;
  let env: ReturnType<typeof useTestDataDir>;

  test.beforeEach(async () => {
    server = await startMcpServer();
    env = useTestDataDir("mcp-apps-ui");
    WHO.agentId = (await createSubAgent({ name: `mcp-apps-ui caller ${process.pid}`, description: "fixture", systemPrompt: "fixture", tools: [] })).id;
    // 072: an agent reaches only the MCP servers its list names.
    await setAgentCapabilities(WHO.agentId, { mcp: ["demo"] });
    writeFileSync(
      join(env.dir, "mcp-servers.json"),
      JSON.stringify([{ name: "demo", transport: "http", endpoint: server.endpoint }]),
    );
  });

  test.afterEach(async () => {
    await env.cleanup();
    await server.close();
  });

  test("a tool declaring _meta.ui.resourceUri yields an mcp-ui payload naming that resource", async () => {
    const res = await callServerTool("demo", "show-board", {}, WHO);
    expect(res.error).toBeUndefined();

    const ui = res.mcpUi;
    expect(ui, "the tool result must be recognised as an MCP app").toBeDefined();
    expect(ui!.resource).toEqual({ server: "demo", uri: UI_URI });
  });

  test("the gateway separates app metadata from the result text", async () => {
    const response = await callServerTool("demo", "show-board", {}, WHO);
    expect(response).toMatchObject({
      result: TOOL_TEXT,
      mcpUi: { resource: { server: "demo", uri: UI_URI }, structured: STRUCTURED },
    });
  });

  test("the payload carries the tool's text so the model still sees the data", async () => {
    const ui = (await callServerTool("demo", "show-board", {}, WHO)).mcpUi;
    expect(ui!.text).toBe(TOOL_TEXT);
    expect(ui!.tool).toBe("show-board");
  });

  test("the payload carries structuredContent, which is where the app reads its data", async () => {
    // Dropping this leaves the app framed, connected, and empty — the worst of
    // the failure modes, because everything looks wired up.
    const ui = (await callServerTool("demo", "show-board", {}, WHO)).mcpUi;
    expect(ui!.structured).toEqual(STRUCTURED);
  });

  test("the HTML is NOT inlined into the tool result", async () => {
    // The model reads this string. The police dashboard's document is 319 KB;
    // inlining it would spend the context window on markup the model cannot use.
    const res = await callServerTool("demo", "show-board", {}, WHO);
    expect(res.error).toBeUndefined();
    expect(res.result).not.toContain("hello from the app");
    expect(server.reads, "calling the tool must not read the resource").toHaveLength(0);
  });

  test("readServerResource fetches the document on demand", async () => {
    const res = await readServerResource("demo", UI_URI, WHO);
    expect(res.error).toBeUndefined();
    expect(res.html).toBe(UI_HTML);
    expect(server.reads).toEqual([UI_URI]);
  });

  test("BOS advertises the MCP Apps client capability so servers can gate on it", async () => {
    // `getUiCapability()` in @modelcontextprotocol/ext-apps reads exactly this
    // key off the CLIENT capabilities, and its documented use is for a server to
    // register an app-enhanced tool only for hosts that can render one — and a
    // text-only tool otherwise. A host that renders apps but never says so gets
    // the text-only branch and no UI, with nothing in either log to explain it.
    await callServerTool("demo", "show-board", {}, WHO);
    expect(server.clientCaps.length).toBeGreaterThan(0);
    const ui = (server.clientCaps[0].extensions as Record<string, { mimeTypes?: string[] }> | undefined)?.[
      "io.modelcontextprotocol/ui"
    ];
    expect(ui?.mimeTypes).toContain("text/html;profile=mcp-app");
  });

  test("callServerToolRaw returns the untouched CallToolResult an app expects", async () => {
    // The agent-facing path extracts result text. An APP is an MCP client:
    // it parses `structuredContent` and
    // `isError` off the real result object, so the frame's proxy must not
    // flatten anything.
    const res = await callServerToolRaw("demo", "show-board", {}, WHO);
    expect(res.error).toBeUndefined();
    expect(res.result).toMatchObject({
      content: [{ type: "text", text: TOOL_TEXT }],
      structuredContent: STRUCTURED,
    });
    expect(typeof res.result).toBe("object");
  });

  test("callServerToolRaw enforces the same allowlist and validation as the agent path", async () => {
    // It is reached from inside a third-party document, so it must not be a
    // softer door into the same gateway.
    expect((await callServerToolRaw("not-a-server", "show-board", {}, WHO)).error).toContain("not-a-server");
    expect((await callServerToolRaw("demo", "no-such-tool", {}, WHO)).error).toContain("no-such-tool");
  });

  test("readServerResource enforces the agent's server allowlist", async () => {
    const res = await readServerResource("not-a-server", UI_URI, WHO);
    expect(res.html).toBeUndefined();
    expect(res.error).toContain("not-a-server");
  });
});
