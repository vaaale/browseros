import { NextRequest, NextResponse } from "next/server";
import { assertCallerOwns, callerFromRequest, ConversationNotYoursError } from "@/lib/assistant/conversation-access";
import { ConversationNotFoundError } from "@/lib/assistant/conversation-store";
import { readJsonBody } from "@/lib/http/json-body";
import { ConversationVoiceRefusedError, getConversationVoice, setConversationVoice } from "@/lib/voice/conversation-voice";
import type { Voice } from "@/lib/voice/types";

export const dynamic = "force-dynamic";

// GET → { voice: ConversationVoice | null }
// PUT { voice: { engine, id, params? } | null } → { voice }
//
// A conversation's voice (066 FR-003), set by its owner: BOS's Assistant (no
// header) or an app through its broker (`x-bos-app`). A thin delegate — the
// checks are setConversationVoice's.

type Ctx = { params: Promise<{ conversationId: string }> };

function refusal(err: unknown): NextResponse {
  if (err instanceof ConversationNotYoursError) return NextResponse.json({ error: err.message }, { status: 403 });
  if (err instanceof ConversationNotFoundError) return NextResponse.json({ error: err.message }, { status: 404 });
  if (err instanceof ConversationVoiceRefusedError) return NextResponse.json({ error: err.message }, { status: err.status });
  return NextResponse.json({ error: (err as Error).message }, { status: 500 });
}

export async function GET(req: NextRequest, ctx: Ctx) {
  const { conversationId } = await ctx.params;
  try {
    assertCallerOwns(conversationId, callerFromRequest(req));
    return NextResponse.json({ voice: await getConversationVoice(conversationId) });
  } catch (err) {
    return refusal(err);
  }
}

export async function PUT(req: NextRequest, ctx: Ctx) {
  const { conversationId } = await ctx.params;
  const bodyResult = await readJsonBody<{ voice?: unknown } | null>(req);
  if (!bodyResult.ok) return NextResponse.json({ error: bodyResult.error }, { status: 400 });
  const body = bodyResult.body;
  if (!body || typeof body !== "object" || !("voice" in body) || body.voice === undefined) {
    return NextResponse.json({ error: "send { voice: { engine, id, params? } } — or { voice: null } to clear it" }, { status: 400 });
  }
  try {
    return NextResponse.json({ voice: await setConversationVoice(conversationId, body.voice as Voice | null, callerFromRequest(req)) });
  } catch (err) {
    return refusal(err);
  }
}
