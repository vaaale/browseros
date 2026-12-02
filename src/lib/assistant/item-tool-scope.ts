import "server-only";
import { ownerOf } from "@/os/chats-dir";
import { itemOfAgent } from "@/lib/agent/subagents/store";

// Which item's tools a run may use (062 FR-008, C-3; design ADR-7).

/** The item whose tools a run may use: the conversation's owner item, when the
 *  agent is one of that item's own agents (itemOfAgent — BOS's provenance
 *  record, by exact id). Otherwise none: a BOS conversation, another item's,
 *  or an agent the item does not ship. THE rule — the run gate and the bridge
 *  both ask it, so what the model is offered and what may run cannot differ. */
export async function itemToolScope(s: { conversationId: string; agentId: string }): Promise<string | undefined> {
  const owner = ownerOf(s.conversationId);
  if (owner === "bos") return undefined;
  return (await itemOfAgent(s.agentId)) === owner.item ? owner.item : undefined;
}
