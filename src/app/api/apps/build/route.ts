import { NextRequest, NextResponse } from "next/server";
import { buildItemFromDir } from "@/lib/apps/build-item";
import { getConversationActiveFeatureBranch } from "@/lib/agent/conversations-server";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

// Build + install a multi-facet ITEM project the developer sub-agent authored
// into its workspace — see src/lib/apps/build-item.ts, which the app_build
// server tool calls too. Validation and dispatch only.
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const branch = await getConversationActiveFeatureBranch(String(body.conversationId ?? ""));
    const result = await buildItemFromDir(
      {
        name: String(body.name ?? ""),
        dir: String(body.dir ?? ""),
        ...(typeof body.entry === "string" ? { entry: body.entry } : {}),
        ...(body.icon ? { icon: String(body.icon) } : {}),
        ...(typeof body.id === "string" ? { id: body.id } : {}),
      },
      branch,
    );
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
