import "server-only";
import { promises as fs } from "fs";
import {
  createConversation,
  deleteAlternative,
  loadConversationVersions,
  readAlternative,
  switchAlternative,
  type ConversationChange,
  deleteConversation,
  getConversationMeta,
  loadConversationMessagesForViewer,
  mutateMessage,
  patchConversationMeta,
  onConversationChanged,
  seedConversation,
  truncateAt,
  type ConversationOpening,
} from "@/lib/assistant/conversation-store";
import { RUN_HOOK_TIMEOUT_MS } from "@/lib/assistant/hooks";
import { recordCallbackFailure } from "@/lib/plugins/status";
import { logger } from "@/lib/logging";
import { ownerOf } from "@/os/chats-dir";
import type { Registrations } from "./ledger";
import { ItemRegistrationRefusedError } from "./refusal";
import { conversationLocation, itemConversationsDir } from "@/lib/assistant/conversation-location";
import { assertCallerOwns } from "@/lib/assistant/conversation-access";
import type { ChatMessage } from "@/lib/assistant/messages";
import type { TurnVersions } from "@/lib/assistant/alternatives";
import { getConversationVoice, setConversationVoice } from "@/lib/voice/conversation-voice";
import type { ConversationVoice, Voice } from "@/lib/voice/types";

// `sdk.conversations` — an item's own conversations (059 FR-025b).
//
// A BINDING, never a second way in. Every method here calls the same store
// functions BOS's own routes call, so the single-writer queue, the
// throw-on-damage reads, the active-run refusals and the sanitize rules apply
// identically. Nothing in this file touches the filesystem for a transcript;
// the one place it does touch disk is `list`, which reads the item's own
// directory, and `delete`, which removes a conversation's attachments.
//
// Scoping is by CONSTRUCTION: the item id comes from the loading plugin's
// binding (057's ledger), and every id an item passes is checked against it.
// An item cannot name another owner because it cannot supply one.

export interface ItemConversations {
  create(opts?: { agentId?: string; opening?: ConversationOpening; meta?: Record<string, unknown> }): Promise<string>;
  seed(conversationId: string, opening: ConversationOpening): Promise<void>;
  read(conversationId: string): Promise<ChatMessage[]>;
  list(): Promise<{ id: string; title?: string; createdAt?: number }[]>;
  truncate(conversationId: string, fromMessageId: string, opts?: { ifRunning?: "cancel" | "refuse" }): Promise<string[]>;
  editMessage(
    conversationId: string,
    messageId: string,
    patch: { content?: string; feedback?: { rating: "up" | "down"; at: number } },
  ): Promise<void>;
  delete(conversationId: string): Promise<void>;
  patchMeta(conversationId: string, patch: Record<string, unknown>): Promise<void>;
  /** The conversation's voice (066 FR-003), or null: it speaks in the global
   *  one. */
  getVoice(conversationId: string): Promise<ConversationVoice | null>;
  /** Give the conversation a voice — `{ engine, id, params? }`, checked
   *  against its engine — or clear it with null. Answers what was stored. */
  setVoice(conversationId: string, voice: Voice | null): Promise<ConversationVoice | null>;
  /** Be told of every cut of one of this item's conversations, whatever made
   *  it — its own `truncate`, a Regenerate or an edit-and-resubmit from its
   *  app (059 FR-020). Registered while the plugin loads; BOS ends it on
   *  unload. Awaited, within a time limit, before the cut's caller continues —
   *  so a Regenerate's new reply starts after the old one's cleanup. A failure
   *  never undoes the cut: it is shown on the plugin's status. */
  onTruncate(observer: (cut: TruncateEvent) => void | Promise<void>): void;
  /** Every turn with kept versions of its reply (064 FR-009): how many, and
   *  which one the transcript holds. Ids only — `readAlternative` for text. */
  alternatives(conversationId: string): Promise<TurnVersions[]>;
  /** An inactive version's messages. */
  readAlternative(conversationId: string, turnId: string, alternativeId: string): Promise<ChatMessage[]>;
  /** Make a kept version the last turn's reply (064 FR-006); answers the
   *  transcript after it. Refused while a run is active, and for any turn but
   *  the last. */
  switchAlternative(conversationId: string, turnId: string, alternativeId: string): Promise<ChatMessage[]>;
  /** Delete one version, never a turn's last (064 FR-010); answers the
   *  transcript after it. */
  deleteAlternative(conversationId: string, turnId: string, alternativeId: string): Promise<ChatMessage[]>;
  /** Be told of every switch and deletion of a version in this item's
   *  conversations, with the ids of the replies that left and came in — so
   *  the item can restore the state the incoming reply produced (064 FR-007,
   *  US2-3). Registered while the plugin loads, ended on unload, delivered
   *  like `onTruncate`. */
  onAlternatives(observer: (change: AlternativesEvent) => void | Promise<void>): void;
}

/** What `onAlternatives` hears. `left.kept` is false when the reply that left
 *  was not a version (an error card) and is gone. */
export type AlternativesEvent =
  | {
      kind: "switched";
      conversationId: string;
      turnId: string;
      left: { alternativeId: string | null; messageIds: string[]; kept: boolean };
      came: { alternativeId: string; messageIds: string[] };
    }
  | {
      kind: "deleted";
      conversationId: string;
      turnId: string;
      deleted: { alternativeId: string; messageIds: string[] };
      came?: { alternativeId: string; messageIds: string[] };
    };

export interface TruncateEvent {
  conversationId: string;
  /** The first message removed. */
  fromMessageId: string;
  /** Every message removed, oldest first — `fromMessageId` among them. */
  removedIds: string[];
  /** Present when the cut reply was MOVED into its turn's kept versions, not
   *  lost — a Regenerate (064 C-3). Its messages can come back through a
   *  switch, so state kept for them should be kept too. */
  keptAs?: { turnId: string; alternativeId: string };
  /** Kept versions that went for good with the turns this cut removed
   *  (064 FR-011). Absent when there were none. */
  alternativesRemoved?: { turnId: string; alternativeId: string; messageIds: string[] }[];
}

/** What `onTruncate` needs from the loading plugin: its ledger, and whether it
 *  is still loading. Absent for a binding no plugin is loading through — then
 *  `onTruncate` is refused like any registration outside a load. */
export interface ItemConversationsBinding {
  registrations: Registrations;
  isLoading: () => boolean;
}

/** Deliver one change to one item's observer, within the hook time limit. A
 *  failure is the ITEM's, so it is shown on the item (Settings → Plugins) and
 *  logged with its cause — and contained: the change is already on disk, and
 *  the caller of a Regenerate must not be told it failed because a cleanup did. */
async function deliver<E extends { conversationId: string }>(
  itemId: string,
  what: "conversations.onTruncate" | "conversations.onAlternatives",
  observer: (e: E) => void | Promise<void>,
  cut: E,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<"timed-out">((resolve) => {
    timer = setTimeout(() => resolve("timed-out"), RUN_HOOK_TIMEOUT_MS);
  });
  try {
    const outcome = await Promise.race([Promise.resolve().then(() => observer(cut)), limit]);
    if (outcome === "timed-out") {
      recordCallbackFailure(itemId, what, { kind: "timed-out", limitMs: RUN_HOOK_TIMEOUT_MS });
      logger().warn("item-conversations", `${itemId}'s ${what} gave no answer within ${RUN_HOOK_TIMEOUT_MS} ms`, { conversationId: cut.conversationId });
    }
  } catch (err) {
    recordCallbackFailure(itemId, what, { kind: "failed", cause: err });
    logger().warn("item-conversations", `${itemId}'s ${what} failed`, { conversationId: cut.conversationId, err: String(err) });
  } finally {
    clearTimeout(timer);
  }
}

export function makeItemConversations(itemId: string, binding?: ItemConversationsBinding): ItemConversations {
  /** Every id an item hands in is checked against the item it IS.
   *
   *  Every method below is `async` even where it only forwards, so this
   *  refusal arrives as a REJECTED PROMISE. A method that looks async and
   *  throws synchronously cannot be caught by the `await`/`.catch` its caller
   *  reasonably writes, and an item's plugin runs in BOS's own process — an
   *  uncaught synchronous throw there is not its problem alone. */
  const mine = (conversationId: string) => {
    assertCallerOwns(conversationId, { item: itemId });
    return conversationId;
  };

  /** Subscribe `relay` to the store's one observer registry for this item's
   *  conversations only. Like a hook set, registered while the plugin loads
   *  (057): a reload then replaces the observer instead of stacking a second
   *  one, and the ledger that ends it on unload is the one being filled. */
  const observe = (
    what: "conversations.onTruncate" | "conversations.onAlternatives",
    observer: unknown,
    relay: (e: ConversationChange) => Promise<void>,
  ) => {
    if (!binding?.isLoading()) {
      throw new ItemRegistrationRefusedError(`plugin "${itemId}" may not register ${what}: callbacks are registered while the plugin loads (in its factory or activate())`);
    }
    if (typeof observer !== "function") {
      throw new ItemRegistrationRefusedError(`plugin "${itemId}" may not register ${what}: the observer is not a function`);
    }
    const end = onConversationChanged(async (e) => {
      const owner = ownerOf(e.conversationId);
      if (owner === "bos" || owner.item !== itemId) return;
      await relay(e);
    });
    binding.registrations.conversationObservers.add(end);
  };

  return {
    create: (opts = {}) =>
      createConversation({ item: itemId }, { agentId: opts.agentId ?? itemId, opening: opts.opening, meta: opts.meta }),

    seed: async (conversationId, opening) => seedConversation(mine(conversationId), opening),

    // Viewer-sanitized: the same transcript a browser opening the chat gets,
    // so an item never sees a shape BOS's own UI would not.
    read: async (conversationId) => loadConversationMessagesForViewer(mine(conversationId)),

    async list() {
      // Owner-scoped by construction, like BOS's own chat list (FR-004): it
      // reads the item's OWN directory, so there is nothing of anyone else's
      // to filter out. No pagination — metadata only, and an item's chat count
      // is small (059 plan, Q-2).
      const dir = itemConversationsDir(itemId);
      const names = await fs.readdir(dir).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return [] as string[];
        throw err;
      });
      const out: { id: string; title?: string; createdAt?: number }[] = [];
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const id = `app.${itemId}.${name.slice(0, -".json".length)}`;
        const meta = await getConversationMeta(id);
        if (meta) out.push({ id, title: meta.title as string | undefined, createdAt: meta.createdAt as number | undefined });
      }
      return out.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    },

    async truncate(conversationId, fromMessageId, opts = {}) {
      const { removedIds } = await truncateAt(mine(conversationId), fromMessageId, {
        ifRunning: opts.ifRunning ?? "refuse",
      });
      return removedIds;
    },

    editMessage: async (conversationId, messageId, patch) => mutateMessage(mine(conversationId), messageId, patch),

    async delete(conversationId) {
      const id = mine(conversationId);
      // Its attachments go with it (059 plan, Q-1): the bytes belong to this
      // conversation, and content-addressing is per-directory, so nothing else
      // references them.
      const loc = await conversationLocation(id);
      await deleteConversation(id);
      if (loc.kind === "item") await fs.rm(loc.attachmentsDir, { recursive: true, force: true });
    },

    patchMeta: async (conversationId, patch) => patchConversationMeta(mine(conversationId), patch, { requireExisting: true }),

    getVoice: async (conversationId) => getConversationVoice(mine(conversationId)),
    setVoice: async (conversationId, voice) => setConversationVoice(mine(conversationId), voice, { item: itemId }),

    onTruncate(observer) {
      // Scoped by construction, like every method here: an item hears its OWN
      // conversations' cuts and no one else's.
      observe("conversations.onTruncate", observer, async (e) => {
        if (e.kind !== "truncated") return;
        await deliver(itemId, "conversations.onTruncate", observer, {
          conversationId: e.conversationId,
          fromMessageId: e.fromMessageId,
          removedIds: [...e.removedIds],
          ...(e.keptAs ? { keptAs: { ...e.keptAs } } : {}),
          ...(e.alternativesRemoved.length ? { alternativesRemoved: e.alternativesRemoved.map((a) => ({ ...a, messageIds: [...a.messageIds] })) } : {}),
        });
      });
    },

    async alternatives(conversationId) {
      return Object.values(await loadConversationVersions(mine(conversationId)));
    },
    readAlternative: async (conversationId, turnId, alternativeId) => readAlternative(mine(conversationId), turnId, alternativeId),
    switchAlternative: async (conversationId, turnId, alternativeId) =>
      (await switchAlternative(mine(conversationId), turnId, alternativeId)).messages,
    deleteAlternative: async (conversationId, turnId, alternativeId) =>
      (await deleteAlternative(mine(conversationId), turnId, alternativeId)).messages,

    onAlternatives(observer) {
      observe("conversations.onAlternatives", observer, async (e) => {
        if (e.kind !== "switched" && e.kind !== "deleted") return;
        await deliver(itemId, "conversations.onAlternatives", observer, structuredClone(e));
      });
    },
  };
}
