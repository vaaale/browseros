import "server-only";
import { getConversationActiveFeatureBranch } from "@/lib/agent/conversations-server";

/**
 * THE feature branch a request runs on: the active branch of the conversation
 * it names — resolved here, on the server (005 FR-012, 038 FR-014; 003 FR-026,
 * FR-029). Never a branch the request names: every route that took one let any
 * request write, read and delete on any branch, a conversation's or not.
 *
 * No conversation, or one with no active branch, is no branch — a write is then
 * refused by the store's gate, and a read sees the base checkout. A damaged
 * conversation, or a stored branch that fails validation, THROWS
 * (getConversationActiveFeatureBranch) rather than reading as "none".
 */
export async function requestBranch(conversationId: unknown): Promise<string | undefined> {
  return typeof conversationId === "string" && conversationId.trim()
    ? getConversationActiveFeatureBranch(conversationId)
    : undefined;
}
