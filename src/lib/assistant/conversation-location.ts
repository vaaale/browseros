import "server-only";
import path from "path";
import { conversationPath, ownerOf } from "@/os/chats-dir";
import { ITEM_CONVERSATIONS_DIR, itemDataDir } from "@/lib/bos-plugins/item-data";
import { isInstalled } from "@/system/marketplace/install/symlinkManager";

// WHERE a conversation's bytes live — decided here and nowhere else
// (tests/assistant/conversation-location-single-source.test.ts), the way
// src/os/chats-dir.ts decides it for BOS's own.
//
// Why a second module rather than a function in chats-dir.ts: resolving an
// app-owned conversation needs `dataDir()`, which is server-only, and
// chats-dir.ts is imported by the BROWSER (src/lib/agent/conversations.ts is
// "use client"). Widening it would drag Node into the client bundle. So
// `ownerOf` stays pure and framework-free over there, and the location — the
// half that needs a filesystem — lives here beside the store (059 §3.1).

/** Where one conversation is stored. `kind` chooses the storage implementation
 *  (059 §3.2); `path` is absolute for an item, VFS-absolute for BOS's own. */
export type ConversationLocation =
  | { kind: "vfs"; path: string }
  | { kind: "item"; item: string; dir: string; path: string; attachmentsDir: string };

/** An id names an item that is not installed. Distinct from "no such
 *  conversation" on purpose (059 FR-010): the files outlive an ordinary
 *  uninstall (FR-003), so answering 404 here would make a reinstallable item
 *  look like data loss. */
export class ItemNotInstalledError extends Error {
  constructor(readonly item: string, conversationId: string) {
    super(`conversation ${JSON.stringify(conversationId)} belongs to item ${JSON.stringify(item)}, which is not installed`);
    this.name = "ItemNotInstalledError";
  }
}

/** The directory holding one item's conversations. Exposed so nothing else
 *  has to join `itemDataDir` with the subdirectory name itself — the layout
 *  stays this module's (tests/assistant/conversation-location-single-source). */
export function itemConversationsDir(itemId: string): string {
  return path.join(itemDataDir(itemId), ITEM_CONVERSATIONS_DIR);
}

export async function conversationLocation(conversationId: string): Promise<ConversationLocation> {
  const owner = ownerOf(conversationId);
  if (owner === "bos") return { kind: "vfs", path: conversationPath(conversationId) };

  // `ownerOf` has already established the shape — `app.<safe item id>.<uuid>` —
  // so the uuid is the segment after the last dot and is safe as a file name.
  if (!(await isInstalled(owner.item))) throw new ItemNotInstalledError(owner.item, conversationId);
  const uuid = conversationId.slice(conversationId.lastIndexOf(".") + 1);
  const dir = path.join(itemDataDir(owner.item), ITEM_CONVERSATIONS_DIR);
  return {
    kind: "item",
    item: owner.item,
    dir,
    path: path.join(dir, `${uuid}.json`),
    // Beside the transcripts, not inside the VFS: a private conversation's
    // images must not appear in the Files app (059 FR-002a, §3.3).
    attachmentsDir: path.join(dir, "attachments"),
  };
}
