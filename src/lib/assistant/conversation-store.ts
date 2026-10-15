import "server-only";
import * as vfs from "@/os/vfs";
import { enqueuePerKey } from "@/lib/agent/write-queue";
import { sanitizeLoadedMessages, normalizeMessages } from "@/lib/agent/conversations-sanitize";
import { withRehydratedBytes, withoutPersistedBytes } from "./attachments";
import type { ChatMessage } from "./messages";
import type { AgentLoopIO } from "./agent-loop";
import { runManager } from "./run-manager";

// Server-side single-writer conversation store. In v2 the agent loop is the
// ONLY writer of message history; every read-modify-write runs as a queued
// critical section per conversation id (same enqueuePerKey the client used),
// preserving file metadata (title, agentId, activeFeatureBranch, …) untouched.

const CHATS_DIR = "/Documents/Chats";

interface ConversationFile {
  id: string;
  title?: string;
  createdAt?: number;
  agentId?: string;
  group?: string;
  activeFeatureBranch?: string;
  archived?: boolean;
  messages: unknown[];
  [key: string]: unknown;
}

function pathFor(conversationId: string): string {
  return `${CHATS_DIR}/${conversationId}.json`;
}

async function readFile(conversationId: string): Promise<ConversationFile | undefined> {
  try {
    const raw = await vfs.readText(pathFor(conversationId));
    const parsed = JSON.parse(raw) as ConversationFile;
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Load the sanitized transcript (empty for a missing/fresh conversation).
 *
 *  Attachment bytes are read back from the VFS here (see ./attachments): the
 *  transcript stores only a path, and the agent loop's next model turn needs
 *  the base64 to build an image block. The BROWSER reads this same file
 *  directly (src/lib/agent/conversations.ts) and deliberately does not go
 *  through here — it renders from the path instead, so a reloaded chat never
 *  ships megabytes of base64 to the client. */
export async function loadConversationMessages(conversationId: string): Promise<ChatMessage[]> {
  return load(conversationId, { runActive: false });
}

/**
 * Load the transcript for a VIEWER — a browser opening or switching to a chat
 * (GET …/messages → run-client's `openConversation`).
 *
 * Same file, one difference: it is run-aware. A conversation with an active
 * run is persisted mid-run by design, and the loop will settle its own tail,
 * so the inert-tail rewrite must not fire — the viewer attaches to the run's
 * event stream right after this and watches it finish live
 * (049-chat-steering US2/FR-011: switching between live conversations is
 * lossless). Once the run has ended, the exact same bytes sanitize as before,
 * which is what keeps `e2e/no-uncommanded-run.spec.ts` honest.
 *
 * `loadConversationMessages` deliberately does NOT do this: its callers (the
 * agent loop's `conversationIO`, edit-resubmit validation, plugins, the
 * scratchpad) feed the transcript back to a MODEL, where an unanswered tool
 * call is a malformed request — and the run active at that moment is their
 * own, so any unsettled tail they see really is a dead run's leftovers.
 */
export async function loadConversationMessagesForViewer(conversationId: string): Promise<ChatMessage[]> {
  return load(conversationId, { runActive: Boolean(runManager().activeFor(conversationId)) });
}

async function load(conversationId: string, opts: { runActive: boolean }): Promise<ChatMessage[]> {
  const file = await readFile(conversationId);
  const messages = Array.isArray(file?.messages) ? file.messages : [];
  return withRehydratedBytes(sanitizeLoadedMessages(messages, opts) as ChatMessage[]);
}

/** Replace the transcript, creating the file (with metadata) when missing. */
export async function saveConversationMessages(
  conversationId: string,
  agentId: string,
  messages: ChatMessage[],
): Promise<void> {
  await enqueuePerKey(conversationId, async () => {
    const existing = await readFile(conversationId);
    const file: ConversationFile = existing ?? {
      id: conversationId,
      title: "New conversation",
      createdAt: Date.now(),
      agentId,
      messages: [],
    };
    file.messages = normalizeMessages(withoutPersistedBytes(messages));
    await vfs.mkdir(CHATS_DIR).catch(() => undefined);
    await vfs.writeText(pathFor(conversationId), JSON.stringify(file, null, 2));
  });
}

/**
 * Patch `activeFeatureBranch` on a conversation file, through the SAME
 * per-conversation queue as `saveConversationMessages`.
 *
 * This exists because the browser's own metadata edits (the chat header's
 * branch selector) used to persist via a plain, unserialized VFS write
 * (`/api/fs`'s generic `write` op) — a completely different code path from
 * this module's queue. The two writers raced: if the agent loop's next
 * message save (its `existing` read taken before the browser's write landed)
 * finished last, it wrote its own stale `activeFeatureBranch` back over the
 * user's clear, silently reverting it. Routing the edit through this queue
 * instead means both writers serialize against the SAME critical section for
 * a given conversation id, so whichever runs second always sees the other's
 * result rather than a stale snapshot.
 */
export async function setConversationActiveFeatureBranch(
  conversationId: string,
  branch: string | undefined,
): Promise<void> {
  await enqueuePerKey(conversationId, async () => {
    const existing = await readFile(conversationId);
    if (!existing) return; // nothing to patch — the conversation doesn't exist yet
    if (branch) existing.activeFeatureBranch = branch;
    else delete existing.activeFeatureBranch;
    await vfs.writeText(pathFor(conversationId), JSON.stringify(existing, null, 2));
  });
}

/**
 * Read one conversation file's METADATA (everything except `messages`).
 *
 * Exists for features that need to know something about a conversation
 * without loading its transcript — 031-self-healing's re-entrancy guard reads
 * the `selfHeal` marker this way (design ADR-4), since the hook context only
 * carries a conversationId.
 */
export async function getConversationMeta(conversationId: string): Promise<Record<string, unknown> | undefined> {
  const file = await readFile(conversationId);
  if (!file) return undefined;
  const { messages: _messages, ...meta } = file;
  void _messages;
  return meta;
}

/**
 * Merge `patch` into a conversation file's metadata, through the SAME
 * per-conversation queue as `saveConversationMessages` — so a metadata write
 * can never race the agent loop's transcript write and lose (see
 * `setConversationActiveFeatureBranch` above for the incident that motivated
 * routing every writer through this one critical section).
 *
 * `messages` is deliberately not patchable here: the loop is the only writer
 * of the transcript.
 */
export async function patchConversationMeta(
  conversationId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  await enqueuePerKey(conversationId, async () => {
    const existing = await readFile(conversationId);
    if (!existing) return; // nothing to patch — the conversation doesn't exist yet
    for (const [key, value] of Object.entries(patch)) {
      if (key === "messages" || key === "id") continue;
      if (value === undefined) delete existing[key];
      else existing[key] = value;
    }
    await vfs.writeText(pathFor(conversationId), JSON.stringify(existing, null, 2));
  });
}

/** The loop's IO facade for one conversation. */
export function conversationIO(conversationId: string, agentId: string): AgentLoopIO {
  return {
    loadMessages: () => loadConversationMessages(conversationId),
    saveMessages: (messages) => saveConversationMessages(conversationId, agentId, messages),
  };
}
