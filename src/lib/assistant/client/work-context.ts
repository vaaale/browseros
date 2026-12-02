// Where a conversation's work happens, as the page knows it (073): Build
// Studio records its selection here for its chat's conversation, and the run
// client sends it with every run start (`run-client.ts`) — the way surface
// tools ride along. The server validates it and keeps it on the conversation;
// this map is only the page's latest word.

export interface WorkContext {
  store: string;
  project?: string;
}

const byConversation = new Map<string, WorkContext>();

/** Record (or clear, with undefined) the work context for a conversation. */
export function setChatWorkContext(conversationId: string, ctx: WorkContext | undefined): void {
  if (ctx) byConversation.set(conversationId, ctx);
  else byConversation.delete(conversationId);
}

/** The work context a run start for this conversation carries, if any. */
export function chatWorkContext(conversationId: string): WorkContext | undefined {
  return byConversation.get(conversationId);
}
