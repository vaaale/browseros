// Where conversations live in the VFS — decided HERE and nowhere else
// (tests/os/chats-dir-single-source.test.ts). Framework-free on purpose: the
// server store, the browser's chat client and the VFS (which roots this subtree
// in canonical data, so history survives a discarded preview) all import it.

import { isSafeItemId } from "./item-id";

/** The VFS directory holding one `<conversationId>.json` per conversation. */
export const CHATS_DIR = "/Documents/Chats";

/** The VFS path of one conversation's file. */
export function conversationPath(conversationId: string): string {
  return `${CHATS_DIR}/${conversationId}.json`;
}

/** A fresh id for a BOS-owned conversation. One copy: it was written out in
 *  src/lib/agent/conversations.ts (the browser) and src/lib/gitops/reconcile.ts
 *  (the server), which is the same duplication `conversationPath` is here to
 *  prevent. An app-owned id is minted by the store instead, which knows the
 *  owner (059 §3.6). */
export function newConversationId(): string {
  return `c-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** Who a conversation belongs to: BOS itself, or one installed item. */
export type ConversationOwner = "bos" | { item: string };

const APP_OWNED_PREFIX = "app.";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The owner a conversation id names (057 FR-008). An app-owned conversation's
 *  id is `app.<itemId>.<uuid>`: the item id is everything between "app." and the
 *  last dot (an item id may itself contain dots; a uuid has none) and must be a
 *  safe item id. Anything else — every id BOS mints (`c-…`), an empty id (a
 *  headless run without a conversation) — is BOS-owned.
 *
 *  Pure: it reads the id and nothing else, so it can only be as trustworthy as
 *  the id — which is why the ANSWER is never the whole story. Every entry point
 *  compares this owner against who is ASKING (059 FR-006,
 *  src/lib/assistant/conversation-access.ts), and the asker's identity comes
 *  from the server, never from the request body. 057 could only refuse every
 *  app-owned id outright, the owner included, because nothing could yet tell
 *  one from the other. */
export function ownerOf(conversationId: string): ConversationOwner {
  if (!conversationId.startsWith(APP_OWNED_PREFIX)) return "bos";
  const rest = conversationId.slice(APP_OWNED_PREFIX.length);
  const lastDot = rest.lastIndexOf(".");
  if (lastDot <= 0) return "bos";
  const item = rest.slice(0, lastDot);
  const uuid = rest.slice(lastDot + 1);
  if (!UUID_RE.test(uuid) || !isSafeItemId(item)) return "bos";
  return { item };
}
