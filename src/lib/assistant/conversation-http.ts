import "server-only";
import { NextResponse } from "next/server";
import { ConversationNotYoursError } from "./conversation-access";
import {
  AlternativeNotFoundError,
  AlternativesVersionError,
  ConversationNotFoundError,
  LastAlternativeError,
  MessageNotFoundError,
  NoTurnToDeleteError,
  NotLastTurnError,
  TurnNotFoundError,
} from "./conversation-store";
import { ActiveRunError } from "./run-manager";
import { ConversationBusyError } from "@/lib/locks/conversation-lock";

// THE answer a conversation route gives for a store failure (064 FR-013,
// design §5). By CLASS, in one place, so every route names the same cause the
// same way — a busy lock is a 503 naming its holder, not a bare 500, and a run
// in progress is a 409 naming the run.
//
// Anything not listed is BOS's own fault and answers 500 with its message.

export function conversationErrorResponse(e: unknown): NextResponse {
  const error = e instanceof Error ? e.message : String(e);
  if (e instanceof ConversationNotYoursError) return NextResponse.json({ ok: false, error }, { status: 403 });
  if (
    e instanceof ConversationNotFoundError ||
    e instanceof MessageNotFoundError ||
    e instanceof TurnNotFoundError ||
    e instanceof AlternativeNotFoundError ||
    e instanceof NoTurnToDeleteError
  ) {
    return NextResponse.json({ error }, { status: 404 });
  }
  if (e instanceof ActiveRunError) {
    return NextResponse.json({ error: `a reply is running in this conversation (${e.activeRunId}) — wait for it to finish`, activeRunId: e.activeRunId }, { status: 409 });
  }
  if (e instanceof NotLastTurnError || e instanceof LastAlternativeError || e instanceof AlternativesVersionError) {
    return NextResponse.json({ error }, { status: 409 });
  }
  if (e instanceof ConversationBusyError) return NextResponse.json({ error, holder: e.holder }, { status: 503 });
  return NextResponse.json({ error }, { status: 500 });
}
