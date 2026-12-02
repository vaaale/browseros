import { NextRequest, NextResponse } from "next/server";
import { callerFromRequest } from "@/lib/assistant/conversation-access";
import { deleteVoice, VoiceLibraryError } from "@/lib/voice/voices";

export const dynamic = "force-dynamic";

// DELETE — a cloned voice (066 FR-011, C-9), through its engine. A thin
// delegate over src/lib/voice/voices.ts.
export async function DELETE(req: NextRequest, ctx: { params: Promise<{ engine: string; id: string }> }) {
  const { engine, id } = await ctx.params;
  try {
    await deleteVoice(engine, id, callerFromRequest(req));
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof VoiceLibraryError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
