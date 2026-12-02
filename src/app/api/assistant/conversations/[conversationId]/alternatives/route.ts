import { NextRequest, NextResponse } from "next/server";
import { assertCallerOwns, callerFromRequest } from "@/lib/assistant/conversation-access";
import { deleteAlternative, readAlternative, switchAlternative } from "@/lib/assistant/conversation-store";
import { conversationErrorResponse } from "@/lib/assistant/conversation-http";
import { readJsonBody } from "@/lib/http/json-body";

export const dynamic = "force-dynamic";

// The versions of a conversation's replies (spec 064, design §5). A thin
// delegate: the owner check (059), the body's shape, and the store.
//
//   GET    ?turnId&alternativeId          → { messages }   an inactive version's text
//   POST   { turnId, alternativeId }       → { messages, alternatives }   switch (the last turn)
//   DELETE { turnId, alternativeId }       → { messages, alternatives }   delete one version

type Ctx = { params: Promise<{ conversationId: string }> };

export async function GET(req: NextRequest, ctx: Ctx) {
  const { conversationId } = await ctx.params;
  try {
    assertCallerOwns(conversationId, callerFromRequest(req));
    const turnId = req.nextUrl.searchParams.get("turnId")?.trim();
    const alternativeId = req.nextUrl.searchParams.get("alternativeId")?.trim();
    if (!turnId || !alternativeId) return NextResponse.json({ error: "turnId and alternativeId are required" }, { status: 400 });
    return NextResponse.json({ messages: await readAlternative(conversationId, turnId, alternativeId) });
  } catch (e) {
    return conversationErrorResponse(e);
  }
}

/** The `{ turnId, alternativeId }` both writes take, or the 400 for it. */
async function target(req: NextRequest): Promise<{ turnId: string; alternativeId: string } | NextResponse> {
  const body = await readJsonBody<{ turnId?: unknown; alternativeId?: unknown }>(req);
  if (!body.ok) return NextResponse.json({ error: body.error }, { status: 400 });
  const turnId = typeof body.body?.turnId === "string" ? body.body.turnId.trim() : "";
  const alternativeId = typeof body.body?.alternativeId === "string" ? body.body.alternativeId.trim() : "";
  if (!turnId || !alternativeId) return NextResponse.json({ error: "turnId and alternativeId are required" }, { status: 400 });
  return { turnId, alternativeId };
}

export async function POST(req: NextRequest, ctx: Ctx) {
  const { conversationId } = await ctx.params;
  try {
    assertCallerOwns(conversationId, callerFromRequest(req));
    const t = await target(req);
    if (t instanceof NextResponse) return t;
    return NextResponse.json(await switchAlternative(conversationId, t.turnId, t.alternativeId));
  } catch (e) {
    return conversationErrorResponse(e);
  }
}

export async function DELETE(req: NextRequest, ctx: Ctx) {
  const { conversationId } = await ctx.params;
  try {
    assertCallerOwns(conversationId, callerFromRequest(req));
    const t = await target(req);
    if (t instanceof NextResponse) return t;
    return NextResponse.json(await deleteAlternative(conversationId, t.turnId, t.alternativeId));
  } catch (e) {
    return conversationErrorResponse(e);
  }
}
