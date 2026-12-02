import "server-only";
import { isReasoningEffort, type ReasoningEffort } from "@/lib/agent/reasoning";
import { readConversationFile, patchConversationMeta } from "./conversation-store";

// A conversation's reasoning effort override (065 FR-004 – FR-006): the
// `reasoningEffort` key of its file, read where a run starts and written by
// the one control that offers it.
//
// ABSENCE IS THE "use default" OPTION (Clarify), not a captured copy of the
// default at the time it was chosen. So clearing deletes the key — which is
// what makes the fallback dynamic, and what makes "I changed my default and
// my old conversations followed" true. Storing the current default instead
// would freeze every conversation at whatever the setting was that day.
//
// Through `patchConversationMeta`, like every other metadata writer, so it
// serializes against the agent loop's own transcript saves rather than racing
// them (see `setConversationActiveFeatureBranch` for the incident).

/** The conversation's override, or undefined when it has none.
 *
 *  A stored value that is not a level THROWS, naming the conversation. Read
 *  as "none", the run would quietly fall back to the provider default while
 *  the selector kept showing the level the user picked — the exact mismatch
 *  between what the UI says and what the model is asked that this feature
 *  exists to make visible. */
export async function getConversationReasoningEffort(conversationId: string): Promise<ReasoningEffort | undefined> {
  const id = conversationId?.trim();
  if (!id) return undefined;
  const file = await readConversationFile(id);
  const stored = file?.reasoningEffort;
  if (stored === undefined || stored === null) return undefined;
  if (!isReasoningEffort(stored)) {
    throw new Error(`conversation ${id} has a damaged reasoningEffort: ${JSON.stringify(stored)}`);
  }
  return stored;
}

/** Set the override, or clear it with `null` (the "Use default" option).
 *
 *  `requireExisting`: a conversation that does not exist cannot carry an
 *  override, and answering "saved" for one that was never written is how the
 *  selector comes to show a setting no run will ever read. */
export async function setConversationReasoningEffort(
  conversationId: string,
  effort: ReasoningEffort | null,
): Promise<void> {
  const id = conversationId?.trim();
  if (!id) throw new Error("setConversationReasoningEffort: conversationId is required");
  if (effort !== null && !isReasoningEffort(effort)) {
    throw new Error(`reasoningEffort must be one of none, low, medium, high, or null to use the provider default (got ${JSON.stringify(effort)})`);
  }
  // `undefined` is what `patchConversationMeta` deletes a key with.
  await patchConversationMeta(id, { reasoningEffort: effort ?? undefined }, { requireExisting: true });
}
