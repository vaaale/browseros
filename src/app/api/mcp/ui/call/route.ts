import { NextRequest, NextResponse } from "next/server";
import { callServerToolRaw } from "@/lib/mcp/gateway";
import { readJsonBody } from "@/lib/http/json-body";

export const dynamic = "force-dynamic";

// The MCP Apps tool proxy (SEP-1865, `serverTools`). A framed app may call tools
// on its own MCP server, but it cannot reach this route itself: the frame is
// sandboxed without `allow-same-origin`, so its origin is opaque and
// `fetch("/api/…")` from inside it is blocked. It posts a `tools/call` request to
// the host, and `McpAppFrame` — which is same-origin — calls this.
//
//   POST { server, tool, arguments, agent } → { result: CallToolResult } | { error }
//
// Two things bound what an app can reach, and both are deliberate:
//
//  * `server` is supplied by the HOST, from the payload BOS itself encoded when
//    the tool ran — not by the app. A document cannot name a different server
//    than the one it came from.
//  * the agent's MCP allowlist is enforced, by going through the same
//    `callServerToolRaw` the agent's own `mcp_tool_call` uses. This is not a
//    softer door into the gateway; it is the same door.
//
// The result is returned RAW. An app is an MCP client: it reads
// `structuredContent` and `isError` off the real result object, so flattening it
// the way the agent-facing path does would break it.
export async function POST(req: NextRequest) {
  const parsed = await readJsonBody<{
    server?: string;
    tool?: string;
    arguments?: Record<string, unknown>;
    agent?: string;
  }>(req);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const body = parsed.body;
  if (!body.server || !body.tool || !body.agent) {
    return NextResponse.json({ error: "server, tool and agent are required" }, { status: 400 });
  }
  const res = await callServerToolRaw(body.server, body.tool, body.arguments ?? {}, { agentId: body.agent, caller: "mcp-app" });
  return NextResponse.json(res.failure ? { error: res.error } : { result: res.result }, {
    status: res.failure ? 502 : 200,
  });
}
