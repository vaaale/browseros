import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/lib/http/json-body";
import { callerFromRequest, ConversationNotYoursError } from "@/lib/assistant/conversation-access";
import { renewClaims } from "@/lib/voice/speech-claims";

export const dynamic = "force-dynamic";

/** The desktop's speech controller renews the claims it holds (061 FR-008). */
export async function POST(req: NextRequest) {
  const read = await readJsonBody<{ claimIds?: unknown }>(req);
  if (!read.ok) return NextResponse.json({ error: read.error }, { status: 400 });
  const ids = read.body.claimIds;
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
    return NextResponse.json({ error: "claimIds must be an array of claim ids" }, { status: 400 });
  }
  try {
    return NextResponse.json(renewClaims(ids, callerFromRequest(req)));
  } catch (err) {
    if (err instanceof ConversationNotYoursError) return NextResponse.json({ error: err.message }, { status: 403 });
    throw err;
  }
}
