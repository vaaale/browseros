import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/json-body";
import { callerFromRequest, ConversationNotYoursError } from "@/lib/assistant/conversation-access";
import { settleSpeech, SpeechClaimError } from "@/lib/voice/speech-claims";
import { SPEECH_OUTCOMES, type SpeechOutcome } from "@/lib/voice/speech-settlement";

export const dynamic = "force-dynamic";

/** The desktop's report of one message's speech (061 FR-007). */
export async function POST(req: NextRequest) {
  const read = await readJsonBody<{ claimId?: unknown; messageId?: unknown; outcome?: unknown; error?: unknown }>(req);
  if (!read.ok) return NextResponse.json({ error: read.error }, { status: 400 });
  const { claimId, messageId, outcome, error } = read.body;
  if (typeof claimId !== "string" || typeof messageId !== "string") {
    return NextResponse.json({ error: "claimId and messageId are required" }, { status: 400 });
  }
  if (!SPEECH_OUTCOMES.includes(outcome as SpeechOutcome) || outcome === "not-spoken") {
    return NextResponse.json({ error: `outcome must be spoken, stopped or failed, not ${JSON.stringify(outcome)}` }, { status: 400 });
  }
  if (error !== undefined && typeof error !== "string") {
    return NextResponse.json({ error: "error must be a string" }, { status: 400 });
  }
  try {
    const result = await settleSpeech(
      claimId,
      { messageId, outcome: outcome as SpeechOutcome, ...(error ? { error } : {}) },
      callerFromRequest(req),
    );
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof ConversationNotYoursError) return NextResponse.json({ error: err.message }, { status: 403 });
    if (err instanceof SpeechClaimError) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
