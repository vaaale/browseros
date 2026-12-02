import "server-only";
import { parseJson } from "@/os/json-file";
import { enqueuePerKey } from "@/lib/agent/write-queue";
import { withConversationLock, runLeaseHolder } from "@/lib/locks/conversation-lock";
import { logger } from "@/lib/logging/server-logger";
import { sanitizeLoadedMessages, normalizeMessages } from "@/lib/agent/conversations-sanitize";
import { withRehydratedBytes, withoutPersistedBytes } from "./attachments";
import { lastUserIndex, newMessageId, stamped, type ChatMessage } from "./messages";
import {
  ALTERNATIVES_VERSION,
  indexOf,
  isCurrentRecord,
  isVersion,
  reconcile,
  replyRange,
  viewOf,
  type AlternativesIndex,
  type TurnVersions,
  type StoredAlternatives,
} from "./alternatives";
import type { AgentLoopIO } from "./agent-loop";
import { ActiveRunError, runManager } from "./run-manager";
import { randomUUID } from "crypto";
import { rm as fsRm } from "fs/promises";
import { remove as vfsRemove } from "@/os/vfs";
import { conversationLocation } from "./conversation-location";
import { readConversationRaw, writeConversationRaw } from "./conversation-storage";
import { newConversationId, type ConversationOwner } from "@/os/chats-dir";

// Server-side single-writer conversation store. In v2 the agent loop is the
// ONLY writer of message history; every read-modify-write runs as a queued
// critical section per conversation id (same enqueuePerKey the client used),
// preserving file metadata (title, agentId, activeFeatureBranch, …) untouched.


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

/** Thrown by a write that requires the conversation to exist and found none. */
export class ConversationNotFoundError extends Error {
  constructor(conversationId: string) {
    super(`conversation ${conversationId} does not exist`);
    this.name = "ConversationNotFoundError";
  }
}

/** Thrown when a message the caller names is not in the conversation. */
export class MessageNotFoundError extends Error {
  constructor(conversationId: string, messageId: string) {
    super(`message ${messageId} not found in conversation ${conversationId}`);
    this.name = "MessageNotFoundError";
  }
}

/** Thrown by deleteLastTurn when there is no user turn to remove. */
export class NoTurnToDeleteError extends Error {
  constructor(conversationId: string) {
    super(`conversation ${conversationId} has no turn to delete`);
    this.name = "NoTurnToDeleteError";
  }
}

/** A turn the caller names is not a user message of the conversation. */
export class TurnNotFoundError extends Error {
  constructor(conversationId: string, turnId: string) {
    super(`turn ${turnId} not found in conversation ${conversationId}`);
    this.name = "TurnNotFoundError";
  }
}

/** Only the last turn's versions can be switched (064 C-1). */
export class NotLastTurnError extends Error {
  constructor(conversationId: string, turnId: string) {
    super(`turn ${turnId} is not the last turn of conversation ${conversationId}; only the latest reply can be switched`);
    this.name = "NotLastTurnError";
  }
}

/** The version the caller names is not a kept version of that turn. */
export class AlternativeNotFoundError extends Error {
  constructor(conversationId: string, turnId: string, alternativeId: string) {
    super(`version ${alternativeId} is not a version of turn ${turnId} in conversation ${conversationId}`);
    this.name = "AlternativeNotFoundError";
  }
}

/** A turn's last version cannot be deleted (064 FR-010). */
export class LastAlternativeError extends Error {
  constructor(conversationId: string, turnId: string) {
    super(`turn ${turnId} of conversation ${conversationId} has one version left; it cannot be deleted`);
    this.name = "LastAlternativeError";
  }
}

/** The conversation's alternatives were written by a NEWER BOS, in a version
 *  this code does not know. They are left byte-for-byte alone, and anything
 *  that would have to rewrite them is refused by name (064 design §2) — the
 *  rule this feature asks of older code, applied to newer. */
export class AlternativesVersionError extends Error {
  constructor(conversationId: string) {
    super(`conversation ${conversationId} keeps its reply versions in a format this BrowserOS does not know; update BrowserOS to change them`);
    this.name = "AlternativesVersionError";
  }
}

/** The keys of a conversation file that are not metadata: the transcript,
 *  the id the store minted, the kept reply versions (064 design §3.4), and the
 *  conversation's voice (066 ADR-3). One list, read by every metadata path — a
 *  patch skips them, a create does not let `meta` supply them, and a metadata
 *  read leaves them out.
 *
 *  A key with a public writer names it: a metadata write that tries to set it
 *  is REFUSED, saying where to go — skipped silently, a caller's voice would be
 *  accepted and dropped (066 G-3). */
const NOT_METADATA = new Map<string, string | undefined>([
  ["messages", undefined],
  ["id", undefined],
  ["alternatives", undefined],
  ["voice", "a conversation's voice is set with conversations.setVoice (PUT /api/assistant/conversations/<id>/voice), which checks it against its engine"],
  ["delegations", "a continuable delegation's transcript is kept by agent_delegate (080, src/lib/assistant/delegations.ts)"],
]);

function metadataOnly(patch: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(patch).filter(([key]) => !NOT_METADATA.has(key)));
}

/** A metadata write named a reserved key that has its own writer. */
export class ReservedMetadataError extends Error {
  constructor(readonly key: string, writer: string) {
    super(`"${key}" is not plain metadata: ${writer}`);
    this.name = "ReservedMetadataError";
  }
}

/** What a metadata WRITE may set — refusing, by name, a reserved key that
 *  has a writer of its own. */
function metadataToWrite(patch: Record<string, unknown>): Record<string, unknown> {
  for (const key of Object.keys(patch)) {
    const writer = NOT_METADATA.get(key);
    if (writer) throw new ReservedMetadataError(key, writer);
  }
  return metadataOnly(patch);
}

/** Set or clear the file's `alternatives` key — absent, not empty, when there
 *  is nothing kept, so a conversation that never regenerated reads exactly as
 *  before (064 FR-005). */
function setAlternatives(file: ConversationFile, value: unknown): void {
  if (value === undefined) delete file.alternatives;
  else file.alternatives = value;
}

/** Read a conversation's bytes through the seam. A location failure — an id
 *  owned by an item that is not installed — propagates as itself, so FR-010's
 *  refusal is never flattened into "could not read". */
async function readRaw(conversationId: string): Promise<string | undefined> {
  return readConversationRaw(await conversationLocation(conversationId));
}

/** Write a conversation file through the seam. The one place its JSON shape is
 *  decided, rather than five identical `JSON.stringify` calls. */
async function writeFile(conversationId: string, file: ConversationFile): Promise<void> {
  await writeConversationRaw(await conversationLocation(conversationId), JSON.stringify(file, null, 2));
}

/** The conversation file, or undefined when there is none yet. A file that
 *  exists but cannot be read or parsed THROWS: every writer here treats
 *  undefined as "create a fresh file", so reporting a damaged file as absent
 *  would let the next save replace the whole transcript with one turn. */
export async function readConversationFile(conversationId: string): Promise<ConversationFile | undefined> {
  let raw: string | undefined;
  try {
    raw = await readRaw(conversationId);
  } catch (err) {
    throw new Error(`could not read conversation ${conversationId}: ${(err as Error).message}`, { cause: err });
  }
  if (raw === undefined) return undefined;
  const parsed = parseJson(raw, `conversation ${conversationId}`);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`conversation ${conversationId} is damaged (not a conversation object)`);
  }
  return parsed as ConversationFile;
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
  return (await loadConversationForViewer(conversationId)).messages;
}

/** Every turn with kept versions, as a viewer draws them (064 FR-009) — for
 *  a caller with no store of its own to keep (an item). `switchable` is false
 *  while a run is active, here or in another process: a switch would be
 *  refused then. */
export async function loadConversationVersions(conversationId: string): Promise<Record<string, TurnVersions>> {
  const { messages, alternatives } = await loadConversationForViewer(conversationId);
  const running = Boolean(runManager().activeInThisProcess(conversationId)) || Boolean(await runLeaseHolder(conversationId));
  return viewOf(messages, alternatives, { running });
}

/** The viewer's transcript and its reply versions (064 design §5), from ONE
 *  read of the file — so the two can never disagree about which read they
 *  came from. */
export async function loadConversationForViewer(conversationId: string): Promise<{ messages: ChatMessage[]; alternatives: AlternativesIndex }> {
  // The cheap, local answer on purpose (063 C-2): this is a READ for a viewer,
  // and a status that is optimistic about another process's run costs nothing.
  const file = await readConversationFile(conversationId);
  const runActive = Boolean(runManager().activeInThisProcess(conversationId));
  const messages = sanitizeLoadedMessages(Array.isArray(file?.messages) ? file.messages : [], { runActive }) as ChatMessage[];
  return {
    messages: await withRehydratedBytes(messages, conversationId),
    alternatives: indexOf(reconcile(messages, file?.alternatives)),
  };
}

async function load(conversationId: string, opts: { runActive: boolean }): Promise<ChatMessage[]> {
  const file = await readConversationFile(conversationId);
  const messages = Array.isArray(file?.messages) ? file.messages : [];
  return withRehydratedBytes(sanitizeLoadedMessages(messages, opts) as ChatMessage[], conversationId);
}

/** Replace the transcript, creating the file (with metadata) when missing. */
export async function saveConversationMessages(
  conversationId: string,
  agentId: string,
  messages: ChatMessage[],
): Promise<void> {
  await enqueuePerKey(conversationId, () => withConversationLock(conversationId, async () => {
    const existing = await readConversationFile(conversationId);
    const file: ConversationFile = existing ?? {
      id: conversationId,
      title: "New conversation",
      createdAt: Date.now(),
      agentId,
      messages: [],
    };
    file.messages = normalizeMessages(withoutPersistedBytes(messages));
    await writeFile(conversationId, file);
  }));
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
  await enqueuePerKey(conversationId, () => withConversationLock(conversationId, async () => {
    const existing = await readConversationFile(conversationId);
    if (!existing) return; // nothing to patch — the conversation doesn't exist yet
    if (branch) existing.activeFeatureBranch = branch;
    else delete existing.activeFeatureBranch;
    await writeFile(conversationId, existing);
  }));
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
  const file = await readConversationFile(conversationId);
  if (!file) return undefined;
  // `id` stays: it is the conversation's own, and readers expect it here.
  return { id: file.id, ...metadataOnly(file) };
}

/**
 * Merge `patch` into a conversation file's metadata, through the SAME
 * per-conversation queue as `saveConversationMessages` — so a metadata write
 * can never race the agent loop's transcript write and lose (see
 * `setConversationActiveFeatureBranch` above for the incident that motivated
 * routing every writer through this one critical section).
 *
 * `messages` is deliberately not patchable here: the loop is the only writer
 * of the transcript — and neither are `id` and `alternatives` (NOT_METADATA).
 */
export async function patchConversationMeta(
  conversationId: string,
  patch: Record<string, unknown>,
  opts: { requireExisting?: boolean; createWith?: { agentId: string } } = {},
): Promise<void> {
  await enqueuePerKey(conversationId, () => withConversationLock(conversationId, async () => {
    let existing = await readConversationFile(conversationId);
    if (!existing) {
      // A caller whose patch MUST land (a conflict session binding, an agent
      // switch) asks for that; otherwise there is nothing to patch yet —
      // unless the caller says what to create: a run start carrying its work
      // context (073) writes it before the loop's first save creates the file,
      // with the very defaults that save would use.
      if (opts.requireExisting) throw new ConversationNotFoundError(conversationId);
      if (!opts.createWith) return;
      existing = { id: conversationId, title: "New conversation", createdAt: Date.now(), agentId: opts.createWith.agentId, messages: [] };
    }
    for (const [key, value] of Object.entries(metadataToWrite(patch))) {
      if (value === undefined) delete existing[key];
      else existing[key] = value;
    }
    await writeFile(conversationId, existing);
  }));
}

/** THE writer of a conversation's `voice` key (066 ADR-3) — reached only
 *  through `setConversationVoice` (src/lib/voice/conversation-voice.ts), which
 *  checks the value; `undefined` removes it. Through the same queue and lock
 *  as every other writer, so it cannot race a run's save — which keeps it: a
 *  save replaces `messages` only. */
export async function writeConversationVoice(conversationId: string, voice: Record<string, unknown> | undefined): Promise<void> {
  await enqueuePerKey(conversationId, () => withConversationLock(conversationId, async () => {
    const existing = await readConversationFile(conversationId);
    if (!existing) throw new ConversationNotFoundError(conversationId);
    if (voice === undefined) delete existing.voice;
    else existing.voice = voice;
    await writeFile(conversationId, existing);
  }));
}

/** THE reader and writer of a conversation's `delegations` key (080) —
 *  reached only through src/lib/assistant/delegations.ts. The update runs
 *  inside the conversation's queue and lock, so delegations running in
 *  parallel in one turn, and the run's own saves, never overwrite each other
 *  (a save replaces `messages` only). */
export async function readConversationDelegations(conversationId: string): Promise<Record<string, unknown>> {
  const file = await readConversationFile(conversationId);
  const d = file?.delegations;
  return d && typeof d === "object" && !Array.isArray(d) ? (d as Record<string, unknown>) : {};
}

export async function updateConversationDelegations(
  conversationId: string,
  update: (current: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  await enqueuePerKey(conversationId, () => withConversationLock(conversationId, async () => {
    const existing = await readConversationFile(conversationId);
    if (!existing) throw new ConversationNotFoundError(conversationId);
    const current = existing.delegations && typeof existing.delegations === "object" && !Array.isArray(existing.delegations)
      ? (existing.delegations as Record<string, unknown>)
      : {};
    const next = update(current);
    if (Object.keys(next).length === 0) delete existing.delegations;
    else existing.delegations = next;
    await writeFile(conversationId, existing);
  }));
}

/** The client-driven message mutations (thumbs feedback, delete-last-turn)
 *  run INSIDE the conversation's write queue and refuse while a run is active
 *  there (055 D-4). The loop holds the transcript in memory and saves the whole
 *  array at every step, so anything written into the file during a run is
 *  overwritten by its next save — a rating would be "accepted, then gone". The
 *  check happens inside the queue so that no run can start between it and the
 *  write: the loop's first read is queued too (conversationIO below). */
async function refuseWhileRunActive(conversationId: string): Promise<void> {
  const active = runManager().activeInThisProcess(conversationId);
  if (active) throw new ActiveRunError(active.id);
  // And a run in ANOTHER process (063 FR-006). A local "no run here" is only
  // ever optimistic, and accepting the write on the strength of it is exactly
  // how the rating is lost: base sees nothing, writes, and the preview's next
  // whole-array save erases it.
  const holder = await runLeaseHolder(conversationId);
  if (holder) throw new ActiveRunError(`a run in pid ${holder.pid} on ${holder.host}${holder.label ? ` (${holder.label})` : ""}`);
}

/** THE in-place edit of a stored message (059 FR-025).
 *
 *  Refused while a run is active, for the same reason feedback already was:
 *  the loop holds the transcript in memory and saves the whole array at every
 *  step, so anything written into the file during a run is overwritten by its
 *  next save — accepted, then gone.
 *
 *  A content edit keeps the message's identity (id, role, createdAt,
 *  attachments) and CLAMPS its cues: cue offsets index into `content`, so a
 *  shortened message must not leave one pointing past the end, where a voice
 *  engine would read into nothing. */
export async function mutateMessage(
  conversationId: string,
  messageId: string,
  patch: { content?: string; feedback?: { rating: "up" | "down"; at: number } },
): Promise<void> {
  await enqueuePerKey(conversationId, () => withConversationLock(conversationId, async () => {
    await refuseWhileRunActive(conversationId);
    const file = await readConversationFile(conversationId);
    if (!file) throw new ConversationNotFoundError(conversationId);
    const msg = (file.messages as Array<Record<string, unknown> | null>).find((m) => m?.id === messageId);
    if (!msg) throw new MessageNotFoundError(conversationId, messageId);

    if (patch.feedback !== undefined) msg.feedback = patch.feedback;
    if (patch.content !== undefined) {
      msg.content = patch.content;
      const cues = msg.cues as { at: number }[] | undefined;
      if (Array.isArray(cues)) {
        msg.cues = cues.map((c) => ({ ...c, at: Math.min(c.at, patch.content!.length) }));
      }
    }
    await writeFile(conversationId, file);
  }));
}

/** Stamp thumbs feedback on one message. A CALLER of mutateMessage (059
 *  FR-025) — the thumbs route is unchanged from the outside. */
export async function setMessageFeedback(
  conversationId: string,
  messageId: string,
  feedback: { rating: "up" | "down"; at: number },
): Promise<void> {
  await mutateMessage(conversationId, messageId, { feedback });
}

/** THE cut (059 FR-020). Remove `fromMessageId` and everything after it, and
 *  report which ids went.
 *
 *  `ifRunning` decides what an active run means:
 *    - `"refuse"` — throw ActiveRunError, which is the 409 `DELETE …/messages`
 *      already answers with;
 *    - `"cancel"` — cancel it and WAIT for it to settle, then cut (settleRunFor
 *      says why the order matters).
 *
 *  Tells the observers (onConversationChanged) once, after the write, when
 *  anything was removed. */
export async function truncateAt(
  conversationId: string,
  fromMessageId: string,
  opts: { ifRunning: "cancel" | "refuse"; keep?: "alternative" },
): Promise<{ removedIds: string[]; messages: ChatMessage[]; keptAs?: { turnId: string; alternativeId: string }; alternatives: AlternativesIndex }> {
  await settleRunFor(conversationId, opts.ifRunning);
  // Under the cross-process lock like every other read-modify-write here
  // (063 FR-002). It was the one writer 063 missed, so a cut in one process
  // could erase what another wrote between its read and its write.
  const cut = await enqueuePerKey(conversationId, () => withConversationLock(conversationId, async () => {
    const file = await readConversationFile(conversationId);
    const stored = Array.isArray(file?.messages) ? file.messages : [];
    const messages = sanitizeLoadedMessages(stored, { runActive: false }) as ChatMessage[];
    const at = messages.findIndex((m) => m.id === fromMessageId);
    if (!file || at === -1) {
      return {
        removedIds: [] as string[],
        kept: messages,
        alternatives: reconcile(messages, file?.alternatives),
        keptAs: undefined,
        alternativesRemoved: [] as RemovedAlternative[],
      };
    }
    const kept = messages.slice(0, at);
    // 064 FR-001: a Regenerate KEEPS the reply it replaces, in this same
    // critical section and this same write as the cut (ADR-4) — kept at the
    // run's end instead, a crash, stop or error while the new reply is being
    // written would lose it.
    const keptAs = opts.keep === "alternative" ? keepReply(conversationId, file, messages, at) : undefined;
    // FR-011: the versions of every turn the cut removes go with it.
    const alternativesRemoved = removedAlternatives(file.alternatives, messages.slice(at));
    const alternatives = reconcile(kept, file.alternatives);
    file.messages = normalizeMessages(withoutPersistedBytes(kept));
    setAlternatives(file, alternatives);
    await writeFile(conversationId, file);
    return { removedIds: messages.slice(at).map((m) => m.id), kept, alternatives, keptAs, alternativesRemoved };
  }));
  // AFTER the queue and the lock are released, not inside them. An observer
  // that reads the conversation it was told about — any real cleanup does —
  // would otherwise wait on the very queue it was running in, forever.
  if (cut.removedIds.length) {
    await notifyChanged({
      kind: "truncated",
      conversationId,
      fromMessageId,
      removedIds: cut.removedIds,
      ...(cut.keptAs ? { keptAs: cut.keptAs } : {}),
      alternativesRemoved: cut.alternativesRemoved,
    });
  }
  return {
    removedIds: cut.removedIds,
    messages: await withRehydratedBytes(cut.kept, conversationId),
    ...(cut.keptAs ? { keptAs: cut.keptAs } : {}),
    alternatives: indexOf(cut.alternatives),
  };
}

/** Move the last turn's reply, which starts at `at`, into that turn's
 *  inactive versions on `file` — unless it is not a version (an error card,
 *  C-4), which is cut and discarded. Throws when `at` is not the start of the
 *  last turn's reply: `keep` exists for Regenerate's cut only, and any other
 *  use is a caller bug, not a request to keep something else. */
function keepReply(
  conversationId: string,
  file: ConversationFile,
  messages: ChatMessage[],
  at: number,
): { turnId: string; alternativeId: string } | undefined {
  const turnAt = lastUserIndex(messages);
  if (turnAt === -1 || at !== turnAt + 1) {
    throw new Error(`keep: "alternative" cuts the last turn's reply; ${messages[at].id} is not its first message in conversation ${conversationId}`);
  }
  if (file.alternatives !== undefined && !isCurrentRecord(file.alternatives)) throw new AlternativesVersionError(conversationId);
  const reply = messages.slice(at);
  if (!isVersion(reply)) return undefined;
  const turnId = messages[turnAt].id;
  const alternativeId = reply[0].id;
  const record = (reconcile(messages, file.alternatives) as StoredAlternatives | undefined) ?? { v: ALTERNATIVES_VERSION, turns: {} };
  const entry = record.turns[turnId] ?? { order: [], inactive: {} };
  record.turns = {
    ...record.turns,
    [turnId]: {
      order: entry.order.includes(alternativeId) ? entry.order : [...entry.order, alternativeId],
      // Persisted exactly as `messages` are (design §3).
      inactive: { ...entry.inactive, [alternativeId]: normalizeMessages(withoutPersistedBytes(reply)) },
    },
  };
  file.alternatives = record;
  return { turnId, alternativeId };
}

/** The inactive versions of the turns whose user messages are in `removed`. */
function removedAlternatives(stored: unknown, removed: ChatMessage[]): RemovedAlternative[] {
  if (!isCurrentRecord(stored)) return [];
  const out: RemovedAlternative[] = [];
  for (const m of removed) {
    const entry = m.role === "user" ? stored.turns[m.id] : undefined;
    if (!entry) continue;
    for (const [alternativeId, body] of Object.entries(entry.inactive)) {
      out.push({ turnId: m.id, alternativeId, messageIds: body.map((b) => b.id) });
    }
  }
  return out;
}

/** The conversation's reply versions as a viewer indexes them (ids only),
 *  reconciled with its transcript. Empty for a missing conversation. */
export async function loadConversationAlternatives(conversationId: string): Promise<AlternativesIndex> {
  const file = await readConversationFile(conversationId);
  const messages = sanitizeLoadedMessages(Array.isArray(file?.messages) ? file.messages : [], { runActive: false }) as ChatMessage[];
  return indexOf(reconcile(messages, file?.alternatives));
}

/** Make sure no run is writing `conversationId` before something rewrites it:
 *  `"refuse"` throws ActiveRunError if one is; `"cancel"` cancels it and WAITS
 *  for it to settle. The cut's own first step, and edit-resubmit's, which must
 *  settle the old run BEFORE it can know what to cut — a reply still being
 *  written is not in the file yet.
 *
 *  The waiting is the point, and it happens BEFORE the queue is taken. The loop
 *  holds the transcript in memory and saves the whole array at every step, so
 *  rewriting while a run is still settling lets its next save put the removed
 *  messages straight back. And the wait cannot happen inside the queue: the
 *  loop's own save takes that same queue, so holding it while awaiting the run
 *  would deadlock. */
export async function settleRunFor(conversationId: string, ifRunning: "cancel" | "refuse"): Promise<void> {
  // A run in ANOTHER process cannot be cancelled from here — there is no run
  // object to abort, and inventing a cross-process cancel channel is a feature
  // 063 does not need. So `cancel` DEGRADES TO REFUSE for one, naming it
  // (063 ADR-3): reporting a cancel that did not happen would be a lie, and
  // `refuse` is the other half of the caller's own option.
  const elsewhere = await runLeaseHolder(conversationId);
  if (elsewhere && !runManager().activeInThisProcess(conversationId)) {
    throw new ActiveRunError(`a run in pid ${elsewhere.pid} on ${elsewhere.host}; it cannot be cancelled from here`);
  }
  const active = runManager().activeInThisProcess(conversationId);
  if (!active) return;
  if (ifRunning === "refuse") throw new ActiveRunError(active.id);
  runManager().cancel(active.id);
  // Contained deliberately: a run that ends by FAILING has still settled,
  // which is all this needs to know, and the failure is reported through the
  // run's own status and events. Letting it surface here would turn "your
  // rewind worked" into "your rewind threw someone else's error".
  await Promise.resolve(active.done).catch((err) => {
    logger().warn("conversation-store", `run ${active.id} failed while being cancelled for a truncation`, {
      conversationId,
      err: String(err),
    });
  });
}

/** What a conversation's observers are told (059 FR-020, 064 FR-007). One
 *  union rather than one registry per kind: a second `globalThis` set beside
 *  the first would be a second mechanism for one concept (064 ADR-5).
 *
 *    - `truncated` — a cut. `keptAs` says the cut reply was MOVED into its
 *      turn's versions, not lost (a Regenerate); `alternativesRemoved` lists
 *      the kept versions that went with the turns the cut removed.
 *    - `switched` — the last turn's active version changed.
 *    - `deleted` — one version is gone for good; `came` is the version that
 *      took its place when it was the active one. */
export type ConversationChange =
  | {
      kind: "truncated";
      conversationId: string;
      fromMessageId: string;
      removedIds: string[];
      keptAs?: { turnId: string; alternativeId: string };
      alternativesRemoved: RemovedAlternative[];
    }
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

export interface RemovedAlternative {
  turnId: string;
  alternativeId: string;
  messageIds: string[];
}

/** Observers are registered rather than imported so the store keeps no
 *  dependency on whoever cares — today `sdk.conversations.onTruncate` and
 *  `.onAlternatives` (item-conversations.ts).
 *
 *  On globalThis, ONE set per process: Next compiles instrumentation.ts, where
 *  item plugins load and register, and the route handlers, where a Regenerate
 *  cuts, into separate module graphs. A module-level Set gave each graph its
 *  own, so no observer ever heard a cut made from a route. */
type ConversationObserver = (change: ConversationChange) => void | Promise<void>;
const OBSERVERS_KEY = "__bosConversationObservers" as const;

function conversationObservers(): Set<ConversationObserver> {
  const g = globalThis as Record<string, unknown>;
  if (!g[OBSERVERS_KEY]) g[OBSERVERS_KEY] = new Set<ConversationObserver>();
  return g[OBSERVERS_KEY] as Set<ConversationObserver>;
}

export function onConversationChanged(fn: ConversationObserver): () => void {
  conversationObservers().add(fn);
  return () => void conversationObservers().delete(fn);
}

/** Tell every observer, after the write and outside the queue and the lock —
 *  an observer that reads the conversation it was told about would otherwise
 *  wait on the very queue it was running in. Awaited, one after another. */
async function notifyChanged(change: ConversationChange): Promise<void> {
  for (const fn of conversationObservers()) {
    try {
      await fn(change);
    } catch (err) {
      // One observer's failure must not undo a change that already happened
      // on disk, nor hide itself.
      logger().warn("conversation-store", `a conversation observer threw on a ${change.kind} change`, {
        conversationId: change.conversationId,
        err: String(err),
      });
    }
  }
}

/** A transcript after a cut, and its reply versions (064 C-2) — from the same
 *  write, so the two can never come from different reads. */
export interface AfterCut {
  messages: ChatMessage[];
  alternatives: AlternativesIndex;
}

/** Remove the last turn: the most recent user message and everything after it.
 *  Now a CALLER of truncateAt (059 FR-021) — it keeps its own "which message"
 *  rule and its 409, and no longer carries a second copy of the cut. */
export async function deleteLastTurn(conversationId: string): Promise<AfterCut> {
  const existing = await enqueuePerKey(conversationId, () => withConversationLock(conversationId, async () => {
    const file = await readConversationFile(conversationId);
    const stored = Array.isArray(file?.messages) ? file.messages : [];
    const messages = sanitizeLoadedMessages(stored, { runActive: false }) as ChatMessage[];
    const idx = lastUserIndex(messages);
    if (!file || idx === -1) throw new NoTurnToDeleteError(conversationId);
    return messages[idx].id;
  }));
  const { messages, alternatives } = await truncateAt(conversationId, existing, { ifRunning: "refuse" });
  return { messages, alternatives };
}

/** One alternatives write: the conversation's transcript and record, read
 *  and checked inside the conversation's critical section, refused while a run
 *  is active in it (here or in another process) — the loop saves the whole
 *  transcript at every step, so a switch written meanwhile would be undone by
 *  its next save (FR-006). `change` gets the sanitized transcript, the turn's
 *  reply range and its reconciled entry, and returns the new transcript and
 *  record plus what to tell the observers (nothing for a no-op). */
async function rewriteVersions(
  conversationId: string,
  turnId: string,
  change: (at: {
    messages: ChatMessage[];
    start: number;
    end: number;
    isLast: boolean;
    record: StoredAlternatives;
  }) => { messages: ChatMessage[]; record: StoredAlternatives; told?: ConversationChange },
): Promise<AfterCut> {
  const done = await enqueuePerKey(conversationId, () => withConversationLock(conversationId, async () => {
    await refuseWhileRunActive(conversationId);
    const file = await readConversationFile(conversationId);
    if (!file) throw new ConversationNotFoundError(conversationId);
    if (file.alternatives !== undefined && !isCurrentRecord(file.alternatives)) throw new AlternativesVersionError(conversationId);
    const messages = sanitizeLoadedMessages(Array.isArray(file.messages) ? file.messages : [], { runActive: false }) as ChatMessage[];
    const range = replyRange(messages, turnId);
    if (!range) throw new TurnNotFoundError(conversationId, turnId);
    const record = (reconcile(messages, file.alternatives) as StoredAlternatives | undefined) ?? { v: ALTERNATIVES_VERSION, turns: {} };
    const out = change({ messages, ...range, isLast: lastUserIndex(messages) === range.start - 1, record });
    if (!out.told) return { messages, alternatives: record, told: undefined };
    const alternatives = reconcile(out.messages, out.record);
    file.messages = normalizeMessages(withoutPersistedBytes(out.messages));
    setAlternatives(file, alternatives);
    await writeFile(conversationId, file);
    return { messages: out.messages, alternatives, told: out.told };
  }));
  // After the queue and the lock, as a cut's observers are told (FR-007).
  if (done.told) await notifyChanged(done.told);
  return { messages: await withRehydratedBytes(done.messages, conversationId), alternatives: indexOf(done.alternatives) };
}

/** The versions of a turn as `order` lists them: the inactive ones and the
 *  transcript's own reply when it is one. */
function versionsOf(record: StoredAlternatives, turnId: string, current: string | null): string[] {
  return record.turns[turnId]?.order ?? (current ? [current] : []);
}

/** Make `alternativeId` the active version of the conversation's LAST turn
 *  (064 FR-006, C-1). The reply it replaces is kept if it is a version, and
 *  discarded if it is not (an error card, C-4). Nothing else changes: no run,
 *  no speech, no rating (FR-008) — a rating lives on its message, so it
 *  travels with its version. Switching to the active version is a no-op that
 *  tells no one. */
export async function switchAlternative(conversationId: string, turnId: string, alternativeId: string): Promise<AfterCut> {
  return rewriteVersions(conversationId, turnId, ({ messages, start, end, isLast, record }) => {
    if (!isLast) throw new NotLastTurnError(conversationId, turnId);
    const reply = messages.slice(start, end);
    const current = isVersion(reply) ? reply[0].id : null;
    if (alternativeId === current) return { messages, record };
    const entry = record.turns[turnId];
    const chosen = entry?.inactive[alternativeId];
    if (!entry || !chosen) throw new AlternativeNotFoundError(conversationId, turnId, alternativeId);
    const inactive = { ...entry.inactive };
    delete inactive[alternativeId];
    if (current) inactive[current] = normalizeMessages(withoutPersistedBytes(reply));
    return {
      messages: [...messages.slice(0, start), ...chosen],
      record: { ...record, turns: { ...record.turns, [turnId]: { order: entry.order, inactive } } },
      told: {
        kind: "switched",
        conversationId,
        turnId,
        left: { alternativeId: current, messageIds: reply.map((m) => m.id), kept: current !== null },
        came: { alternativeId, messageIds: chosen.map((m) => m.id) },
      },
    };
  });
}

/** Delete one version of a turn, never its last (064 FR-010). An inactive
 *  version of any turn may go — the transcript does not change. The ACTIVE
 *  version only on the last turn, where deleting it is a switch: the next
 *  version in order comes in, else the previous (the mockup's "shows the next
 *  one"). */
export async function deleteAlternative(conversationId: string, turnId: string, alternativeId: string): Promise<AfterCut> {
  return rewriteVersions(conversationId, turnId, ({ messages, start, end, isLast, record }) => {
    const reply = messages.slice(start, end);
    const current = isVersion(reply) ? reply[0].id : null;
    const order = versionsOf(record, turnId, current);
    if (!order.includes(alternativeId)) throw new AlternativeNotFoundError(conversationId, turnId, alternativeId);
    if (order.length <= 1) throw new LastAlternativeError(conversationId, turnId);
    const entry = record.turns[turnId];
    const inactive = { ...entry.inactive };
    if (alternativeId !== current) {
      const gone = inactive[alternativeId];
      delete inactive[alternativeId];
      return {
        messages,
        record: { ...record, turns: { ...record.turns, [turnId]: { order: entry.order, inactive } } },
        told: { kind: "deleted", conversationId, turnId, deleted: { alternativeId, messageIds: gone.map((m) => m.id) } },
      };
    }
    if (!isLast) throw new NotLastTurnError(conversationId, turnId);
    const at = order.indexOf(alternativeId);
    const next = order[at + 1] ?? order[at - 1];
    const came = inactive[next];
    delete inactive[next];
    return {
      messages: [...messages.slice(0, start), ...came],
      record: { ...record, turns: { ...record.turns, [turnId]: { order: entry.order, inactive } } },
      told: {
        kind: "deleted",
        conversationId,
        turnId,
        deleted: { alternativeId, messageIds: reply.map((m) => m.id) },
        came: { alternativeId: next, messageIds: came.map((m) => m.id) },
      },
    };
  });
}

/** An inactive version's messages, for its owner (064 FR-009) — what the
 *  index leaves out. The ACTIVE version is the transcript's, read from there. */
export async function readAlternative(conversationId: string, turnId: string, alternativeId: string): Promise<ChatMessage[]> {
  const file = await readConversationFile(conversationId);
  if (!file) throw new ConversationNotFoundError(conversationId);
  const messages = sanitizeLoadedMessages(Array.isArray(file.messages) ? file.messages : [], { runActive: false }) as ChatMessage[];
  if (!replyRange(messages, turnId)) throw new TurnNotFoundError(conversationId, turnId);
  const record = reconcile(messages, file.alternatives);
  const body = isCurrentRecord(record) ? record.turns[turnId]?.inactive[alternativeId] : undefined;
  if (!body) throw new AlternativeNotFoundError(conversationId, turnId, alternativeId);
  return withRehydratedBytes(body, conversationId);
}

/** Thrown by seedConversation when the conversation already has messages. */
export class ConversationNotEmptyError extends Error {
  constructor(conversationId: string) {
    super(`conversation ${conversationId} already has messages`);
    this.name = "ConversationNotEmptyError";
  }
}

export interface ConversationOpening {
  role: "assistant";
  content: string;
}

/** Create a conversation, optionally with the assistant already speaking
 *  (059 FR-015).
 *
 *  The id is minted HERE, from the owner: an item cannot choose one, so it can
 *  neither collide with an existing conversation nor name an owner that is not
 *  itself. Returns the new id. */
export async function createConversation(
  owner: ConversationOwner,
  opts: { agentId: string; opening?: ConversationOpening; meta?: Record<string, unknown> },
): Promise<string> {
  const conversationId = owner === "bos" ? newConversationId() : `app.${owner.item}.${randomUUID()}`;
  // Refused before anything is written: a reserved key with its own writer.
  const meta = metadataToWrite(opts.meta ?? {});
  // Resolve before taking the queue, so an id whose item is not installed is
  // refused without a half-written file (FR-010).
  await conversationLocation(conversationId);
  await enqueuePerKey(conversationId, () => withConversationLock(conversationId, async () => {
    const file: ConversationFile = {
      id: conversationId,
      title: "New conversation",
      createdAt: Date.now(),
      agentId: opts.agentId,
      ...meta,
      messages: opts.opening ? normalizeMessages([openingMessage(opts.opening)]) : [],
    };
    await writeFile(conversationId, file);
  }));
  return conversationId;
}

/** Write the opening message into an EMPTY conversation (059 FR-016).
 *
 *  Refused when the conversation already has messages, and while a run is
 *  active — the loop holds the transcript in memory and saves the whole array
 *  at each step, so a greeting written under a live run would be overwritten by
 *  its next save. Together those two refusals are what make an item's "restart
 *  from the greeting" safe: it can only ever fill a chat a rollback emptied. */
export async function seedConversation(conversationId: string, opening: ConversationOpening): Promise<void> {
  await enqueuePerKey(conversationId, () => withConversationLock(conversationId, async () => {
    await refuseWhileRunActive(conversationId);
    const file = await readConversationFile(conversationId);
    if (!file) throw new ConversationNotFoundError(conversationId);
    if (Array.isArray(file.messages) && file.messages.length > 0) throw new ConversationNotEmptyError(conversationId);
    file.messages = normalizeMessages([openingMessage(opening)]);
    await writeFile(conversationId, file);
  }));
}

/** The opening is a transcript message like any other: its own id and its own
 *  time, so nothing downstream has to special-case it. */
function openingMessage(opening: ConversationOpening): ChatMessage {
  return stamped({ id: newMessageId(), role: opening.role, content: opening.content });
}

/** Remove a conversation's file (059 FR-025b). Through the same queue as
 *  every other writer, so it cannot land between a save's read and its write.
 *  An already-absent conversation is not an error: delete is idempotent. */
export async function deleteConversation(conversationId: string): Promise<void> {
  const loc = await conversationLocation(conversationId);
  await enqueuePerKey(conversationId, () => withConversationLock(conversationId, async () => {
    await refuseWhileRunActive(conversationId);
    if (loc.kind === "vfs") {
      await vfsRemove(loc.path);
      return;
    }
    await fsRm(loc.path, { force: true });
  }));
}

/** The loop's IO facade for one conversation. The first read goes through the
 *  conversation's write queue, so a client mutation already queued (and past
 *  its "no run" check) lands before the loop takes its in-memory copy. */
export function conversationIO(conversationId: string, agentId: string): AgentLoopIO {
  return {
    loadMessages: () => enqueuePerKey(conversationId, () => loadConversationMessages(conversationId)),
    saveMessages: (messages) => saveConversationMessages(conversationId, agentId, messages),
  };
}
