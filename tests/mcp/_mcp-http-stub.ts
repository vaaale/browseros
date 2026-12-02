// A real MCP server on loopback speaking streamable HTTP, for the gateway's
// call-policy tests (062 T002). The SDK's own McpServer, a fresh one per HTTP
// request (stateless, the tests/mcp/mcp-apps-ui.test.ts pattern), so BOS's
// client is driven over the actual SDK transport — never a stubbed client.
//
// Tools:
//   echo  { text, …required }  → `structuredContent: { echoed: text }` and the text
//   fails                      → a result with `isError: true` (the tool ran and failed)
//   slow  { ms }               → a progress notification every 50 ms for `ms`, then "slept <ms>"
//   stall                      → never answers
//
// Every JSON-RPC message the server receives is recorded by method — so a test
// can assert what reached the server (`tools/call`), and that a stop sent
// `notifications/cancelled`. `setEchoRequired` changes echo's input schema
// between calls (a server whose schema changed, 062 A-5).
//
// Loopback only: tests/_no-external-network.cjs allows it.

import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

export interface McpHttpStub {
  endpoint: string;
  /** Every JSON-RPC message received, in order: its method and params. */
  received: { method: string; params?: Record<string, unknown> }[];
  /** How many messages of `method` arrived. */
  count(method: string): number;
  /** The `tools/call` requests that arrived, by tool name. */
  calls(): string[];
  /** echo's extra required string fields (default none). */
  setEchoRequired(fields: string[]): void;
  close(): Promise<void>;
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

export async function startMcpHttpStub(name = "stub"): Promise<McpHttpStub> {
  const received: McpHttpStub["received"] = [];
  let echoRequired: string[] = [];

  function server(): McpServer {
    const mcp = new McpServer({ name, version: "1.0.0" });
    const echoShape: Record<string, z.ZodString> = { text: z.string() };
    for (const f of echoRequired) echoShape[f] = z.string();
    mcp.registerTool("echo", { description: "Echo text back, structured.", inputSchema: echoShape }, async (args) => ({
      ...text(String(args.text)),
      structuredContent: { echoed: args.text },
    }));
    mcp.registerTool("fails", { description: "A tool that runs and fails.", inputSchema: {} }, async () => ({
      ...text("stub: the tool failed"),
      isError: true,
    }));
    mcp.registerTool(
      "slow",
      { description: "Sleep, reporting progress every 50 ms.", inputSchema: { ms: z.number() } },
      async ({ ms }, extra) => {
        const token = extra._meta?.progressToken;
        const steps = Math.max(1, Math.ceil(ms / 50));
        for (let i = 1; i <= steps; i++) {
          await new Promise((r) => setTimeout(r, 50));
          if (token !== undefined) {
            await extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: i, total: steps } });
          }
        }
        return text(`slept ${ms}`);
      },
    );
    mcp.registerTool("stall", { description: "Never answers.", inputSchema: {} }, () => new Promise(() => {}));
    return mcp;
  }

  const http = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
        for (const m of Array.isArray(body) ? body : body ? [body] : []) {
          if (typeof m?.method === "string") received.push({ method: m.method, params: m.params });
        }
        const mcp = server();
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, body);
      })();
    });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as { port: number }).port;
  return {
    endpoint: `http://127.0.0.1:${port}/mcp`,
    received,
    count: (method) => received.filter((m) => m.method === method).length,
    calls: () => received.filter((m) => m.method === "tools/call").map((m) => String(m.params?.name)),
    setEchoRequired: (fields) => {
      echoRequired = fields;
    },
    close: () =>
      new Promise<void>((resolve) => {
        // A stalled call holds its response open: end every connection.
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}
