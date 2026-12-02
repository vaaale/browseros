import { NextRequest, NextResponse } from "next/server";
import { assertCallerOwns, callerFromRequest, ConversationNotYoursError } from "@/lib/assistant/conversation-access";
import { readJsonBody } from "@/lib/http/json-body";
import { isReasoningEffort } from "@/lib/agent/reasoning";
import { getConversationMeta, ConversationNotFoundError } from "@/lib/assistant/conversation-store";
import { setConversationReasoningEffort } from "@/lib/assistant/conversation-reasoning";

export const dynamic = "force-dynamic";

// PATCH { reasoningEffort: "none" | "low" | "medium" | "high" | null } — the
// conversation's reasoning override (065 FR-004, FR-005). `null` is the "Use
// default" option and REMOVES the key, so the conversation follows whatever
// the provider default is at the moment rather than a copy of it.
//
// Its own route, like `archive` and `voice`, rather than a key on the generic
// metadata PATCH: that one refuses an empty value by design (a title and an
// agentId must be non-empty), and clearing is half of what this does.
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ conversationId: string }> }) {
  const { conversationId } = await ctx.params;
  try {
    assertCallerOwns(conversationId, callerFromRequest(req));
  } catch (err) {
    if (!(err instanceof ConversationNotYoursError)) throw err;
    return NextResponse.json({ ok: false, error: err.message }, { status: 403 });
  }
  const bodyResult = await readJsonBody<{ reasoningEffort?: unknown }>(req);
  if (!bodyResult.ok) return NextResponse.json({ ok: false, error: bodyResult.error }, { status: 400 });
  const value = bodyResult.body.reasoningEffort;
  if (value !== null && !isReasoningEffort(value)) {
    return NextResponse.json(
      { ok: false, error: `reasoningEffort must be one of none, low, medium, high, or null to use the provider default` },
      { status: 400 },
    );
  }
  if (!(await getConversationMeta(conversationId))) {
    return NextResponse.json({ ok: false, error: `Conversation "${conversationId}" not found` }, { status: 404 });
  }
  try {
    await setConversationReasoningEffort(conversationId, value);
  } catch (err) {
    if (!(err instanceof ConversationNotFoundError)) throw err;
    return NextResponse.json({ ok: false, error: err.message }, { status: 404 });
  }
  return NextResponse.json({ ok: true, meta: await getConversationMeta(conversationId) });
}
