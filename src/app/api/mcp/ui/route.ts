import { NextRequest, NextResponse } from "next/server";
import { readServerResource } from "@/lib/mcp/gateway";

export const dynamic = "force-dynamic";

// The second half of MCP Apps (SEP-1865). `callServerTool` returns a REFERENCE
// to a `ui://…` resource rather than the document, so the tool result stays
// small enough to sit in the model's context; the chat card resolves that
// reference here when it renders.
//
//   GET ?server=<name>&uri=<ui://…>&agent=<id>  → { html, mimeType } | { error }
//
// A thin delegate: the allowlist, the connection and the read all belong to the
// gateway, which is testable without a NextRequest.
export async function GET(req: NextRequest) {
  const p = new URL(req.url).searchParams;
  const server = p.get("server");
  const uri = p.get("uri");
  if (!server || !uri) {
    return NextResponse.json({ error: "server and uri are required" }, { status: 400 });
  }
  const res = await readServerResource(server, uri, p.get("agent") || undefined);
  return NextResponse.json(res, { status: res.error ? 502 : 200 });
}
