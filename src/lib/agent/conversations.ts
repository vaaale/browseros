"use client";

import { useSyncExternalStore } from "react";
import { fsClient } from "@/lib/os-client";
import { DEFAULT_AGENT_ID } from "@/lib/agent/agent-ids";
import { enqueuePerKey } from "@/lib/agent/write-queue";
import { CHATS_DIR, conversationPath, newConversationId as newId } from "@/os/chats-dir";
import { responseError } from "@/lib/http/response-error";
import { readLocal, writeLocal } from "@/lib/browser-storage";
import { isReasoningEffort, type ReasoningEffort } from "@/lib/agent/reasoning";

/**
 * Conversations live as one JSON file per chat under the user's VFS at
 * /Documents/Chats/<id>.json. Each file holds metadata AND message history.
 *
 * Conversations are keyed by agentId: each agent has its own conversation list
 * and its own active-conversation pointer (tracked in localStorage). This
 * replaces the old `group` partition field — agentId is now the sole organising
 * key, so embedded surfaces (Build Studio, etc.) use whichever agent they are
 * configured to use and share that agent's conversation history.
 */

export interface Conversation {
  id: string;
  title: string;
  createdAt: number;
  agentId: string;
  activeFeatureBranch?: string;
  /** This conversation's reasoning effort, overriding the provider default
   *  (065 FR-004). ABSENT is the "Use default" option — not a captured copy
   *  of the default, so changing the default moves this conversation too. */
  reasoningEffort?: ReasoningEffort;
  /** Archived conversations are hidden from default lists and read-only until
   *  unarchived. Missing = false — the flag is additive, no migration. */
  archived?: boolean;
}

interface State {
  conversations: Conversation[];
  activeByAgent: Record<string, string>;
  loaded: boolean;
  /** The last load or save that failed, for the panel to show. Every change
   *  here is applied to the screen first, so without this a failed save looks
   *  exactly like a successful one until the next reload. */
  error?: string;
}

export { CHATS_DIR };
const ACTIVE_KEY_PREFIX = "bos.activeConversation.";
const DEFAULT_TITLE = "New conversation";
const SERVER_SNAPSHOT: State = { conversations: [], activeByAgent: {}, loaded: false };

const titleGenInFlight = new Set<string>();


function normalizeAgentId(agentId?: string): string | undefined {
  if (typeof agentId !== "string") return undefined;
  const trimmed = agentId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function freshConversation(agentId: string): Conversation {
  const id = newId();
  return { id, title: DEFAULT_TITLE, createdAt: Date.now(), agentId };
}

function chatPath(id: string): string {
  return conversationPath(id);
}

interface ConversationFile {
  id: string;
  title: string;
  createdAt: number;
  agentId?: string;
  group?: string; // legacy field — read for migration, never written
  activeFeatureBranch?: string;
  reasoningEffort?: ReasoningEffort;
  archived?: boolean;
  messages: unknown[];
}

/** A conversation file's metadata. Throws when it cannot be read or is not a
 *  conversation — the list reports those rather than dropping them unseen. */
async function readConversationFile(id: string): Promise<ConversationFile> {
  const content = await fsClient.read(chatPath(id));
  const parsed = JSON.parse(content) as ConversationFile;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${id}.json is not a conversation`);
  }
  // Migration: old files stored a `group` field instead of (or in addition to)
  // agentId. If agentId is missing, derive it from group: a non-default group
  // (e.g. "build-studio") maps 1-to-1 to an agent id of the same name. The
  // legacy default group ("assistant") maps to DEFAULT_AGENT_ID.
  const rawAgentId = typeof parsed.agentId === "string" && parsed.agentId ? parsed.agentId : undefined;
  const rawGroup = typeof parsed.group === "string" && parsed.group ? parsed.group : undefined;
  const agentId = normalizeAgentId(rawAgentId)
    ?? (rawGroup && rawGroup !== "assistant" ? rawGroup : undefined)
    ?? DEFAULT_AGENT_ID;
  return {
    id: parsed.id ?? id,
    title: typeof parsed.title === "string" ? parsed.title : "Conversation",
    createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
    agentId,
    activeFeatureBranch: typeof parsed.activeFeatureBranch === "string" && parsed.activeFeatureBranch ? parsed.activeFeatureBranch : undefined,
    // A value that is not a level is read as no override — and SAID SO by the
    // selector falling back to "Use default", which is the truth about what
    // the run will do: the server refuses to run a damaged one at all.
    reasoningEffort: isReasoningEffort(parsed.reasoningEffort) ? parsed.reasoningEffort : undefined,
    archived: typeof parsed.archived === "boolean" ? parsed.archived : false,
    messages: Array.isArray(parsed.messages) ? parsed.messages : [],
  };
}

// Raw write of a NEW conversation's file — call only from inside an
// enqueuePerKey(<conversation id>) task. Nothing here rewrites an existing
// conversation: metadata changes go through patchMeta (the server's queue),
// and the agent loop is the only writer of messages. The server side is
// crash-safe already (writeFileAtomic: temp + fsync + rename).
async function writeConversationFile(file: ConversationFile): Promise<void> {
  await fsClient.write(chatPath(file.id), JSON.stringify(file, null, 2));
}

/** Persist a rename or an agent switch through the server's per-conversation
 *  queue (PATCH /api/assistant/conversations/<id>). It used to be a
 *  read-modify-write of the file from here, beside that queue: it raced the
 *  agent loop's saves, and whenever its read failed it wrote the conversation
 *  back with no messages. Queued on this page's chain too, so it lands after
 *  this page's own create write for a brand-new conversation. */
async function patchMeta(id: string, patch: { title?: string; agentId?: string }): Promise<void> {
  await enqueuePerKey(id, async () => {
    const res = await fetch(`/api/assistant/conversations/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw new Error(await responseError(res));
  });
}

let state: State | null = null;
let loadPromise: Promise<void> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

// Storage the browser refuses (private mode, a full quota): the active
// conversation is then simply not remembered across reloads.
function readActiveId(agentId: string): string | null {
  return readLocal(ACTIVE_KEY_PREFIX + agentId);
}

function persistActiveId(agentId: string, id: string): void {
  writeLocal(ACTIVE_KEY_PREFIX + agentId, id);
}

/** Record a failed load or save for the panel (see State.error). */
function reportStoreError(what: string, err: unknown): void {
  console.error(`[BOS] ${what}`, err);
  const error = `${what}: ${err instanceof Error ? err.message : String(err)}`;
  setState({ ...(state ?? { conversations: [], activeByAgent: {}, loaded: true }), error });
}

/** Clear the reported error (the panel's dismiss). */
export function dismissConversationStoreError(): void {
  if (state?.error) setState({ ...state, error: undefined });
}

function resolveActiveByAgent(conversations: Conversation[]): Record<string, string> {
  const active: Record<string, string> = {};
  for (const c of conversations) {
    if (active[c.agentId]) continue;
    const stored = readActiveId(c.agentId);
    const valid = stored && conversations.some((x) => x.agentId === c.agentId && x.id === stored);
    active[c.agentId] = valid ? stored! : conversations.find((x) => x.agentId === c.agentId)!.id;
  }
  return active;
}

async function loadFromVfs(): Promise<void> {
  const conversations: Conversation[] = [];
  let error: string | undefined;
  try {
    await fsClient.mkdir(CHATS_DIR);
    const entries = await fsClient.list(CHATS_DIR);
    const files = entries.filter((e) => e.type === "file" && e.name.endsWith(".json"));
    // Each file on its own: one that cannot be read must not hide the others,
    // and is named in the error rather than dropped unseen.
    const results = await Promise.allSettled(files.map((e) => readConversationFile(e.name.replace(/\.json$/, ""))));
    const unreadable: string[] = [];
    results.forEach((r, i) => {
      if (r.status === "rejected") {
        unreadable.push(`${files[i].name} (${(r.reason as Error).message})`);
        return;
      }
      const file = r.value;
      conversations.push({ id: file.id, title: file.title, createdAt: file.createdAt, agentId: file.agentId!, activeFeatureBranch: file.activeFeatureBranch, reasoningEffort: file.reasoningEffort, archived: file.archived });
    });
    conversations.sort((a, b) => b.createdAt - a.createdAt);
    if (unreadable.length) {
      error = `${unreadable.length} conversation${unreadable.length === 1 ? "" : "s"} could not be read: ${unreadable.join(", ")}`;
      console.error(`[BOS] ${error}`);
    }
  } catch (err) {
    error = `Could not load conversations: ${(err as Error).message}`;
    console.error("[BOS] Could not load conversations", err);
  }

  // The default agent always has at least one conversation — a NEW one, so
  // seeding never touches a history that merely failed to load.
  if (!conversations.some((c) => c.agentId === DEFAULT_AGENT_ID)) {
    const seed = freshConversation(DEFAULT_AGENT_ID);
    conversations.unshift(seed);
    try {
      await enqueuePerKey(seed.id, () => writeConversationFile({ ...seed, messages: [] }));
    } catch (err) {
      // Shown anyway, so the chat stays usable; the server creates the file
      // with the first run's save.
      console.error("[BOS] Could not save the new conversation", err);
      error ??= `Could not save the new conversation: ${(err as Error).message}`;
    }
  }

  const activeByAgent = resolveActiveByAgent(conversations);
  for (const [agentId, id] of Object.entries(activeByAgent)) persistActiveId(agentId, id);
  state = { conversations, activeByAgent, loaded: true, ...(error ? { error } : {}) };
  notify();
}

function ensureLoading(): Promise<void> {
  if (!loadPromise) loadPromise = loadFromVfs();
  return loadPromise;
}

function get(): State {
  if (typeof window === "undefined") return SERVER_SNAPSHOT;
  if (!state) {
    void ensureLoading();
    return SERVER_SNAPSHOT;
  }
  return state;
}

function setState(next: State): void {
  state = next;
  notify();
}

/** The conversation a composer's message goes to: this agent's active one once
 *  the list has loaded, else a new one. Waiting for the load matters — a send
 *  in the first moments after a chat opens found no active conversation yet
 *  and silently started a NEW one, so a steer from a second window (049
 *  FR-014), or a voice auto-submit, landed in an empty conversation instead of
 *  the running one on screen. */
export async function conversationForSend(agentId: string = DEFAULT_AGENT_ID): Promise<string> {
  await ensureLoading();
  return (state ?? get()).activeByAgent[agentId] ?? newConversation(agentId);
}

export async function newConversation(agentId: string = DEFAULT_AGENT_ID): Promise<string> {
  await ensureLoading();
  const conv = freshConversation(agentId);
  const current = state ?? { conversations: [], activeByAgent: {}, loaded: true };
  persistActiveId(agentId, conv.id);
  setState({
    conversations: [conv, ...current.conversations],
    activeByAgent: { ...current.activeByAgent, [agentId]: conv.id },
    loaded: true,
  });
  try {
    await enqueuePerKey(conv.id, async () => {
      const file: ConversationFile = {
        id: conv.id,
        title: conv.title,
        createdAt: conv.createdAt,
        agentId: conv.agentId,
        archived: false,
        messages: [],
      };
      if (conv.activeFeatureBranch) file.activeFeatureBranch = conv.activeFeatureBranch;
      await writeConversationFile(file);
    });
  } catch (err) {
    reportStoreError("Could not save the new conversation", err);
  }
  return conv.id;
}

/** Set which feature branch this conversation's developer harness work targets.
 *  The empty string clears the selection.
 *
 *  Persists via a dedicated server endpoint (PATCH /api/assistant/feature-
 *  branches), NOT the generic VFS write `writeConversationFile` used to use —
 *  that raced against the v2 agent loop's own message saves
 *  (conversation-store.ts), which read the file independently and write
 *  their OWN snapshot of `activeFeatureBranch` back verbatim. Whichever write
 *  landed last won, so a clear made while (or just before) a turn was saving
 *  could be silently reverted. The dedicated endpoint funnels through
 *  conversation-store.ts's own per-conversation queue, so both writers now
 *  serialize against the same critical section instead of racing. */
export async function setConversationActiveFeatureBranch(id: string, branch: string): Promise<void> {
  await ensureLoading();
  const normalized = branch.trim();
  const activeFeatureBranch = normalized.length > 0 ? normalized : undefined;
  const current = state ?? get();
  const conv = current.conversations.find((c) => c.id === id);
  if (!conv || conv.activeFeatureBranch === activeFeatureBranch) return;
  const next = activeFeatureBranch
    ? { ...conv, activeFeatureBranch }
    : (() => {
        const rest = { ...conv };
        delete rest.activeFeatureBranch;
        return rest;
      })();
  setState({
    ...current,
    conversations: current.conversations.map((c) => (c.id === id ? next : c)),
  });
  try {
    const res = await fetch("/api/assistant/feature-branches", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: id, branch: activeFeatureBranch ?? "" }),
    });
    if (!res.ok) throw new Error(await responseError(res));
  } catch (err) {
    reportStoreError("Could not save the conversation's feature branch", err);
  }
}

/** Set this conversation's reasoning effort, or clear it with `null` — the
 *  "Use default" option, which stores NO override so the conversation keeps
 *  following whatever the provider default is at the moment (065 FR-005).
 *
 *  Optimistic, then persisted through a dedicated endpoint that funnels into
 *  conversation-store.ts's per-conversation queue — never a plain VFS write,
 *  which would race the agent loop's own message saves (see
 *  `setConversationActiveFeatureBranch` for the incident that motivated it). */
export async function setConversationReasoningEffort(id: string, effort: ReasoningEffort | null): Promise<void> {
  await ensureLoading();
  const current = state ?? get();
  const conv = current.conversations.find((c) => c.id === id);
  if (!conv || (conv.reasoningEffort ?? null) === effort) return;
  const next = effort
    ? { ...conv, reasoningEffort: effort }
    : (() => {
        const rest = { ...conv };
        delete rest.reasoningEffort;
        return rest;
      })();
  setState({ ...current, conversations: current.conversations.map((c) => (c.id === id ? next : c)) });
  try {
    const res = await fetch(`/api/assistant/conversations/${encodeURIComponent(id)}/reasoning`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reasoningEffort: effort }),
    });
    if (!res.ok) throw new Error(await responseError(res));
  } catch (err) {
    reportStoreError("Could not save the conversation's reasoning effort", err);
  }
}

/** Archive or unarchive a conversation. Archived conversations are hidden from
 *  the default lists of every surface and read-only (server-enforced at
 *  POST /api/assistant/runs) until unarchived; nothing is deleted.
 *
 *  Optimistic: the in-memory store updates immediately (both app surfaces
 *  re-render off the same singleton), then the change persists via a dedicated
 *  endpoint that funnels through conversation-store.ts's per-conversation
 *  queue — NOT a plain VFS write, which would race the agent loop's own
 *  message saves (see setConversationActiveFeatureBranch's doc comment for
 *  the incident that motivated this pattern). */
export async function setConversationArchived(id: string, archived: boolean): Promise<void> {
  await ensureLoading();
  const current = state ?? get();
  const conv = current.conversations.find((c) => c.id === id);
  if (!conv || (conv.archived ?? false) === archived) return;
  const next = { ...conv, archived };
  setState({
    ...current,
    conversations: current.conversations.map((c) => (c.id === id ? next : c)),
  });
  try {
    const res = await fetch(`/api/assistant/conversations/${encodeURIComponent(id)}/archive`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ archived }),
    });
    if (!res.ok) throw new Error(await responseError(res));
  } catch (err) {
    reportStoreError(archived ? "Could not archive the conversation" : "Could not unarchive the conversation", err);
  }
}

/** Auto-archive every conversation whose active feature branch is `branch` —
 *  called by both promote surfaces (desktop-topbar VersionControls and
 *  Settings → Versions) right after a successful promote and BEFORE their
 *  `window.location.reload()`, which must await it (ADR-7).
 *
 *  Leads with `ensureLoading()` — load-bearing, not style: the store is a lazy
 *  singleton and neither promote surface subscribes to it, so a topbar promote
 *  with no chat/Build Studio window ever opened would otherwise read an empty
 *  snapshot and archive nothing. Dispatches the keepalive PATCHes directly
 *  rather than through `setConversationArchived` — its optimistic setState is
 *  dead weight on a path that reloads immediately. Best-effort by contract: a
 *  failure here must never fail the promote, so nothing thrown escapes. */
export async function archiveConversationsForBranch(branch: string): Promise<void> {
  if (!branch) return;
  try {
    await ensureLoading();
    const current = state ?? get();
    // Only currently-non-archived conversations: archive is a state, not a
    // one-shot — a conversation the user manually unarchived after an earlier
    // promote of the same branch is simply matched (and re-archived) or not
    // based on its flag right now.
    const targets = current.conversations.filter((c) => c.activeFeatureBranch === branch && !c.archived);
    const results = await Promise.allSettled(
      targets.map(async (c) => {
        const res = await fetch(`/api/assistant/conversations/${encodeURIComponent(c.id)}/archive`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ archived: true }),
          // The caller reloads right after — keepalive lets an in-flight PATCH
          // survive the navigation instead of being aborted with it.
          keepalive: true,
        });
        if (!res.ok) throw new Error(`PATCH /api/assistant/conversations/${c.id}/archive failed: ${res.status}`);
      }),
    );
    for (const r of results) {
      if (r.status === "rejected") console.warn(`Auto-archive on promote of ${branch} skipped a conversation`, r.reason);
    }
  } catch (err) {
    console.warn(`Auto-archive on promote of ${branch} failed`, err);
  }
}

/** Reassign a conversation to a different agent (personality). Updates the
 *  in-memory state immediately so the UI re-renders, then persists the change to
 *  the conversation's file (preserving its message history). */
export async function setConversationAgent(id: string, agentId: string): Promise<void> {
  await ensureLoading();
  const current = state ?? get();
  const conv = current.conversations.find((c) => c.id === id);
  if (!conv || conv.agentId === agentId) return;
  const next = { ...conv, agentId };
  setState({
    ...current,
    conversations: current.conversations.map((c) => (c.id === id ? next : c)),
  });
  try {
    await patchMeta(id, { agentId });
  } catch (err) {
    reportStoreError("Could not save the conversation's agent", err);
  }
}

// id is globally unique; the agentId is inferred from the conversation.
export function selectConversation(id: string): void {
  const current = get();
  const conv = current.conversations.find((c) => c.id === id);
  if (!conv || current.activeByAgent[conv.agentId] === id) return;
  persistActiveId(conv.agentId, id);
  setState({ ...current, activeByAgent: { ...current.activeByAgent, [conv.agentId]: id } });
}

/** Select a conversation that may not be in the client's list yet, re-reading
 *  it from the VFS first if needed.
 *
 *  035-spec-promote-conflict-escalation: the conflict-resolution conversation
 *  is created SERVER-side by the reconciliation pipeline's escalation, so a
 *  browser that was already open has never seen it. The Build Studio conflict
 *  pane calls this to bind its (existing) chat to that conversation — which is
 *  what makes the agent↔user channel the existing chat rather than a second
 *  mechanism (FR-007a). */
export async function selectConversationById(id: string): Promise<void> {
  await ensureLoading();
  if (!(state ?? get()).conversations.some((c) => c.id === id)) {
    loadPromise = loadFromVfs();
    await loadPromise;
  }
  selectConversation(id);
}

export async function deleteConversation(id: string): Promise<void> {
  await ensureLoading();
  const current = state ?? get();
  const target = current.conversations.find((c) => c.id === id);
  const agentId = target?.agentId ?? DEFAULT_AGENT_ID;
  let conversations = current.conversations.filter((c) => c.id !== id);
  const activeByAgent = { ...current.activeByAgent };

  // The default agent always keeps at least one thread.
  if (agentId === DEFAULT_AGENT_ID && !conversations.some((c) => c.agentId === DEFAULT_AGENT_ID)) {
    const seed = freshConversation(DEFAULT_AGENT_ID);
    conversations = [seed, ...conversations];
    activeByAgent[DEFAULT_AGENT_ID] = seed.id;
    persistActiveId(DEFAULT_AGENT_ID, seed.id);
    try {
      await enqueuePerKey(seed.id, () => writeConversationFile({ ...seed, messages: [] }));
    } catch (err) {
      console.error("Failed to seed replacement conversation", err);
    }
  } else if (activeByAgent[agentId] === id) {
    const next = conversations.find((c) => c.agentId === agentId);
    if (next) {
      activeByAgent[agentId] = next.id;
      persistActiveId(agentId, next.id);
    } else {
      delete activeByAgent[agentId];
    }
  }

  setState({ conversations, activeByAgent, loaded: true });
  try {
    // Queued so this page's own pending write for the conversation settles
    // first instead of racing the removal. (Removing a missing file succeeds.)
    await enqueuePerKey(id, () => fsClient.remove(chatPath(id)));
  } catch (err) {
    reportStoreError("Could not delete the conversation — it will be back after a reload", err);
  }
}

export async function renameConversation(id: string, title: string): Promise<void> {
  const current = get();
  const conv = current.conversations.find((c) => c.id === id);
  if (!conv) return;
  const next = { ...conv, title };
  setState({
    ...current,
    conversations: current.conversations.map((c) => (c.id === id ? next : c)),
  });
  try {
    await patchMeta(id, { title });
  } catch (err) {
    reportStoreError("Could not rename the conversation", err);
  }
}

interface AnyMessage {
  role?: string;
  content?: unknown;
  toolCalls?: unknown[];
}

function readMessage(m: unknown): AnyMessage | null {
  return m && typeof m === "object" ? (m as AnyMessage) : null;
}

function firstUserText(messages: unknown[]): string | null {
  for (const m of messages) {
    const x = readMessage(m);
    if (x?.role === "user" && typeof x.content === "string" && x.content.trim().length > 0) {
      return x.content;
    }
  }
  return null;
}

function firstAssistantText(messages: unknown[]): string | null {
  for (const m of messages) {
    const x = readMessage(m);
    if (x?.role !== "assistant") continue;
    if (typeof x.content === "string" && x.content.trim().length > 0) return x.content;
  }
  return null;
}

export async function maybeGenerateTitleInBackground(id: string, messages: unknown[]): Promise<void> {
  if (titleGenInFlight.has(id)) return;
  const meta = state?.conversations.find((c) => c.id === id);
  if (!meta || meta.title !== DEFAULT_TITLE) return;
  const userText = firstUserText(messages);
  const assistantText = firstAssistantText(messages);
  if (!userText || !assistantText) return;

  titleGenInFlight.add(id);
  try {
    const res = await fetch("/api/assistant/title", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userMessage: userText, assistantMessage: assistantText }),
    });
    if (!res.ok) throw new Error(await responseError(res));
    const data = (await res.json()) as { title?: string };
    const title = data.title?.trim();
    if (!title) return;
    const cur = state?.conversations.find((c) => c.id === id);
    if (!cur || cur.title !== DEFAULT_TITLE) return;
    await renameConversation(id, title);
  } catch (err) {
    // Best-effort by design: the conversation keeps its default title.
    console.warn(`[BOS] could not generate a title for ${id}`, err);
  } finally {
    titleGenInFlight.delete(id);
  }
}

function useStoreState(): State {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      void ensureLoading();
      return () => listeners.delete(cb);
    },
    () => get(),
    () => SERVER_SNAPSHOT,
  );
}

/** Conversations for an agent + that agent's active conversation id. */
export function useConversations(agentId: string = DEFAULT_AGENT_ID): {
  conversations: Conversation[];
  activeId: string;
  loaded: boolean;
} {
  const s = useStoreState();
  return {
    conversations: s.conversations.filter((c) => c.agentId === agentId),
    activeId: s.activeByAgent[agentId] ?? "",
    loaded: s.loaded,
  };
}

/** The last conversation load or save that failed, if it has not been dismissed. */
export function useConversationStoreError(): string | undefined {
  return useStoreState().error;
}

/** All conversations across agents + each agent's active id. */
export function useAllConversations(): {
  conversations: Conversation[];
  activeByAgent: Record<string, string>;
  loaded: boolean;
} {
  const s = useStoreState();
  return { conversations: s.conversations, activeByAgent: s.activeByAgent, loaded: s.loaded };
}

export function useActiveConversationId(agentId: string = DEFAULT_AGENT_ID): string {
  return useConversations(agentId).activeId;
}

/** Active conversation object for an agent.
 *  Returns null while loading or if the agent has no conversations. */
export function useActiveConversation(agentId: string = DEFAULT_AGENT_ID): Conversation | null {
  const s = useStoreState();
  const id = s.activeByAgent[agentId];
  if (!id) return null;
  return s.conversations.find((c) => c.id === id) ?? null;
}
