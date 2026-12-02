import { NextRequest, NextResponse } from "next/server";
import { assertCallerOwns, callerFromRequest, ConversationNotYoursError } from "@/lib/assistant/conversation-access";
import { readJsonBody } from "@/lib/http/json-body";
import { patchConversation, type ConversationPatch } from "@/lib/agent/conversations-server";
import { ConversationNotFoundError } from "@/lib/assistant/conversation-store";

export const dynamic = "force-dynamic";

const PATCHABLE = ["title", "agentId"] as const;

// PATCH { title?, agentId? } — rename a conversation or switch its agent.
// Through the conversation store's per-conversation queue, so it serializes
// against the agent loop's own message saves; the browser used to do this as
// a read-modify-write of the file beside that queue, and wrote the
// conversation back with no messages whenever its read failed.
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ conversationId: string }> }) {
  const { conversationId } = await ctx.params;
  try {
    assertCallerOwns(conversationId, callerFromRequest(req));
  } catch (err) {
    if (!(err instanceof ConversationNotYoursError)) throw err;
    return NextResponse.json({ ok: false, error: err.message }, { status: 403 });
  }
  const bodyResult = await readJsonBody<Record<string, unknown>>(req);
  if (!bodyResult.ok) return NextResponse.json({ ok: false, error: bodyResult.error }, { status: 400 });
  const body = bodyResult.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ ok: false, error: "the body must be an object" }, { status: 400 });
  }
  const unknown = Object.keys(body).filter((k) => !(PATCHABLE as readonly string[]).includes(k));
  if (unknown.length) {
    return NextResponse.json({ ok: false, error: `not patchable here: ${unknown.join(", ")}` }, { status: 400 });
  }
  const patch: ConversationPatch = {};
  for (const key of PATCHABLE) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.trim()) {
      return NextResponse.json({ ok: false, error: `${key} must be a non-empty string` }, { status: 400 });
    }
    patch[key] = value.trim();
  }
  if (!Object.keys(patch).length) {
    return NextResponse.json({ ok: false, error: `nothing to patch: send ${PATCHABLE.join(" and/or ")}` }, { status: 400 });
  }
  try {
    await patchConversation(conversationId, patch);
  } catch (err) {
    if (err instanceof ConversationNotFoundError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: 404 });
    }
    throw err;
  }
  return NextResponse.json({ ok: true });
}
