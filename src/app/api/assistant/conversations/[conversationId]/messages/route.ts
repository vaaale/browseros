import { NextRequest, NextResponse } from "next/server";
import { assertCallerOwns, callerFromRequest } from "@/lib/assistant/conversation-access";
import { deleteLastTurn, loadConversationForViewer, setMessageFeedback } from "@/lib/assistant/conversation-store";
import { conversationErrorResponse } from "@/lib/assistant/conversation-http";
import { readJsonBody } from "@/lib/http/json-body";

export const dynamic = "force-dynamic";

// A thin delegate: the owner check (059), the body's shape, the store — and
// every failure through the one mapping (conversationErrorResponse, 064 §11),
// so a busy lock is a 503 naming its holder here as in every conversation
// route, and a run in progress a 409 naming the run.

type Ctx = { params: Promise<{ conversationId: string }> };

// GET — the transcript as a viewer should see it, and its reply versions.
// Run-aware: a conversation whose run is still going is returned as persisted
// (the caller attaches to the run's event stream next), while an ended mid-run
// tail is still made inert.
export async function GET(req: NextRequest, ctx: Ctx) {
  const { conversationId } = await ctx.params;
  try {
    assertCallerOwns(conversationId, callerFromRequest(req));
    // The reply versions beside the transcript, from the same read (064 §5).
    const { messages, alternatives } = await loadConversationForViewer(conversationId);
    return NextResponse.json({ messages, alternatives });
  } catch (e) {
    return conversationErrorResponse(e);
  }
}

// PATCH { messageId, feedback: { rating, at } } — stamp thumbs feedback on a
// message. The transcript is server-owned; the mutation lives in the store
// (setMessageFeedback), which runs it inside the conversation's write queue and
// refuses while a reply is running — a rating written then would be overwritten
// by the loop's next whole-transcript save (055 D-4). The memory fast loop
// reads the stamp from the file.
export async function PATCH(req: NextRequest, ctx: Ctx) {
  const { conversationId } = await ctx.params;
  try {
    assertCallerOwns(conversationId, callerFromRequest(req));
    const bodyResult = await readJsonBody<{ messageId?: string; feedback?: { rating?: string; at?: number } }>(req);
    if (!bodyResult.ok) return NextResponse.json({ error: bodyResult.error }, { status: 400 });
    const body = bodyResult.body ?? {};
    const messageId = body.messageId?.trim();
    const rating = body.feedback?.rating;
    if (!messageId || (rating !== "up" && rating !== "down")) {
      return NextResponse.json({ error: "messageId and feedback.rating (up|down) are required" }, { status: 400 });
    }
    await setMessageFeedback(conversationId, messageId, { rating, at: body.feedback?.at ?? Date.now() });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return conversationErrorResponse(e);
  }
}

// DELETE — remove the last turn: the most recent user message and everything
// after it (its assistant/tool responses), or just the trailing user message if
// the agent never responded. Like feedback, it runs inside the conversation's
// write queue and is refused while a run is active (deleteLastTurn).
export async function DELETE(req: NextRequest, ctx: Ctx) {
  const { conversationId } = await ctx.params;
  try {
    assertCallerOwns(conversationId, callerFromRequest(req));
    // The index too (064 C-2): the turn before becomes the last one, and its
    // kept versions switchable again.
    const { messages, alternatives } = await deleteLastTurn(conversationId);
    return NextResponse.json({ messages, alternatives });
  } catch (e) {
    return conversationErrorResponse(e);
  }
}
