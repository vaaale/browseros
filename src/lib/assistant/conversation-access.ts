import "server-only";
import { ownerOf, type ConversationOwner } from "@/os/chats-dir";
import { isSafeItemId } from "@/os/item-id";

// WHO may address a conversation (059 §3.4).
//
// Two questions, deliberately separate:
//   - who OWNS this conversation?  → `ownerOf(id)`, pure, from the id (057);
//   - who is ASKING?               → the caller identity, which differs by
//     entry point and is never self-asserted (FR-007):
//
//     routes            → the broker's PARENT FRAME, which knows which item an
//                         app is; a value the iframe supplies is ignored;
//     server tools      → the RUN's own conversation owner
//                         (`ToolContext.conversationId` → `ownerOf`), so a tool
//                         running in a BOS chat is BOS;
//     sdk.conversations → the LOADING ITEM's id, bound by 057's ledger — an
//                         item cannot name another owner because it cannot
//                         supply one.
//
// 057 could not do this: with no store behind the owner, it refused every
// `app.<item>.<uuid>` id outright, for everyone, including the owner
// (`assertConversationIdUsable`). This replaces that holding position with the
// rule it was holding the place for.

/** A caller addressed a conversation that belongs to someone else.
 *
 *  Deliberately NOT a 404. Reporting a refusal as absence makes a permissions
 *  bug indistinguishable from data loss, and tells the caller that the
 *  conversation does not exist when it does (059 FR-009, AGENTS.md §1.2). */
export class ConversationNotYoursError extends Error {
  constructor(
    readonly conversationId: string,
    readonly owner: ConversationOwner,
    readonly caller: ConversationOwner,
  ) {
    super(
      `conversation ${JSON.stringify(conversationId)} belongs to ${describe(owner)} and cannot be addressed by ${describe(caller)}`,
    );
    this.name = "ConversationNotYoursError";
  }
}

function describe(owner: ConversationOwner): string {
  return owner === "bos" ? "BrowserOS" : `item ${JSON.stringify(owner.item)}`;
}

export function sameOwner(a: ConversationOwner, b: ConversationOwner): boolean {
  if (a === "bos" || b === "bos") return a === b;
  return a.item === b.item;
}

/** Refuse unless `caller` owns `conversationId`.
 *
 *  BOS's own chat passes `"bos"` and is refused an app-owned conversation —
 *  the same answer it gets today. An item passes its own id and is allowed into
 *  its own, which is what 059 changes. */
export function assertCallerOwns(conversationId: string, caller: ConversationOwner): void {
  const owner = ownerOf(conversationId);
  if (!sameOwner(owner, caller)) throw new ConversationNotYoursError(conversationId, owner, caller);
}

/** The header the PARENT-FRAME broker sets to say which installed app it is
 *  relaying for. */
export const CALLER_APP_HEADER = "x-bos-app";

/** Who a request speaks for.
 *
 *  Only same-origin code can set this header, and same-origin code is BOS's
 *  own: an installed marketplace app runs at an OPAQUE origin and cannot
 *  `fetch` these routes at all — which is why the broker exists (040). So the
 *  identity comes from the parent frame, which knows which app it is relaying
 *  for, and never from a value the iframe supplied (059 FR-007).
 *
 *  No header — BOS's own chat, the scheduler, a server-side caller — is BOS. */
export function callerFromRequest(req: { headers: Headers }): ConversationOwner {
  const app = req.headers.get(CALLER_APP_HEADER)?.trim();
  return app && isSafeItemId(app) ? { item: app } : "bos";
}

/** Refuse unless `caller` owns the conversation a run belongs to (059 FR-012).
 *
 *  Run ownership is DERIVED, never stored: a run carries its conversation id,
 *  and the conversation's id carries its owner. One guard for all five
 *  `/api/assistant/runs/[runId]/*` routes — copying the comparison into each
 *  is the policy duplication AGENTS.md §1.3 forbids at any count. */
export function assertRunCallerOwns(run: { conversationId: string }, caller: ConversationOwner): void {
  assertCallerOwns(run.conversationId, caller);
}
