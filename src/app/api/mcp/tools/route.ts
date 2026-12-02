import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/json-body";
import { findTools, listServerTools, getToolSchema, callServerTool } from "@/lib/mcp/gateway";

export const dynamic = "force-dynamic";

// The MCP tool gateway endpoint (014-mcp-tool-gateway). `agent` — required —
// names the agent whose allowed servers are reached; there is no active-agent
// fallback on the server.
//   GET ?server=<name>           → that server's tools (name + description + schema)
//   GET ?find=<query>            → tools matching the query across allowed servers
//   GET ?server=<name>&tool=<t>  → inputSchema for a single tool
//   POST { server, tool, arguments, agent } → execute a tool, returns its result
export async function GET(req: NextRequest) {
  const p = new URL(req.url).searchParams;
  const agentId = p.get("agent");
  if (!agentId) return NextResponse.json({ error: "agent is required — the agent whose allowed MCP servers to reach" }, { status: 400 });
  const who = { agentId, caller: "api" };
  const server = p.get("server");
  const tool = p.get("tool");
  if (server && tool) return NextResponse.json(await getToolSchema(server, tool, who));
  if (server) return NextResponse.json(await listServerTools(server, who));
  return NextResponse.json(await findTools(p.get("find") ?? "", who));
}

export async function POST(req: NextRequest) {
  const parsed = await readJsonBody<{
    server?: string;
    tool?: string;
    arguments?: Record<string, unknown>;
    args?: Record<string, unknown>;
    agent?: string;
  }>(req);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const body = parsed.body;
  if (!body.server || !body.tool || !body.agent) {
    return NextResponse.json({ error: "server, tool and agent are required" }, { status: 400 });
  }
  const args = body.arguments ?? body.args ?? {};
  return NextResponse.json(await callServerTool(body.server, body.tool, args, { agentId: body.agent, caller: "api" }));
}
