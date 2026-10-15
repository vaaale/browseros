import { NextRequest, NextResponse } from "next/server";
import { callServerToolRaw } from "@/lib/mcp/gateway";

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
  try {
    const body = (await req.json()) as {
      server?: string;
      tool?: string;
      arguments?: Record<string, unknown>;
      agent?: string;
    };
    if (!body.server || !body.tool) {
      return NextResponse.json({ error: "server and tool are required" }, { status: 400 });
    }
    const res = await callServerToolRaw(body.server, body.tool, body.arguments ?? {}, body.agent);
    return NextResponse.json(res.error ? { error: res.error } : { result: res.result }, {
      status: res.error ? 502 : 200,
    });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
