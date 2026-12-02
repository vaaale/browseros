import { NextRequest, NextResponse } from "next/server";
import { assertCallerOwns, callerFromRequest, ConversationNotYoursError } from "@/lib/assistant/conversation-access";
import { readJsonBody } from "@/lib/http/json-body";
import { getConversationMeta, patchConversationMeta } from "@/lib/assistant/conversation-store";

export const dynamic = "force-dynamic";

// PATCH { archived: boolean } — set or clear a conversation's archived flag
// (038-conversation-archive). Routed through conversation-store.ts's own
// per-conversation queue — not a plain VFS write — so this serializes against
// the v2 agent loop's own message saves instead of racing them (the same
// pattern, and reason, as the feature-branches PATCH route).
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ conversationId: string }> }) {
  const { conversationId } = await ctx.params;
  try {
    assertCallerOwns(conversationId, callerFromRequest(req));
  } catch (err) {
    if (!(err instanceof ConversationNotYoursError)) throw err;
    return NextResponse.json({ ok: false, error: err.message }, { status: 403 });
  }
  const bodyResult = await readJsonBody<{ archived?: unknown }>(req);
  if (!bodyResult.ok) return NextResponse.json({ ok: false, error: bodyResult.error }, { status: 400 });
  const body: { archived?: unknown } = bodyResult.body;
  if (typeof body.archived !== "boolean") {
    return NextResponse.json({ ok: false, error: "archived (boolean) is required" }, { status: 400 });
  }
  if (!(await getConversationMeta(conversationId))) {
    return NextResponse.json({ ok: false, error: `Conversation "${conversationId}" not found` }, { status: 404 });
  }
  await patchConversationMeta(conversationId, { archived: body.archived });
  const meta = await getConversationMeta(conversationId);
  return NextResponse.json({ ok: true, meta });
}
