"use client";

// RunClient — the browser side of server-owned runs and the programmatic embed
// API. Responsibilities:
//   - start / stop runs over the runs HTTP API;
//   - attach to a run's NDJSON event stream (replay + live), reconnect with
//     ?since= after network drops;
//   - execute FRONTEND tool dispatches through the existing tool kernel
//     (timeouts, in-band errors, settle guarantees) and post the result back —
//     first claim wins, so N tabs never double-execute;
//   - feed every event into the chat store projection.
//
// Handlers are registered by name: global frontend tools once at app start,
// surface tools per mounted embed (register/unregister with the component).

import { runToolHandler } from "@/lib/agent/tool-kernel";
import { getVoiceConfig } from "@/lib/voice/client/config-store";
import { desktopSpeech } from "@/lib/voice/client/desktop-speech";
import type { ConversationVoice } from "@/lib/voice/types";
import { chatMessageIds, chatStoreSource } from "@/lib/voice/client/chat-speech-source";
import { maybeGenerateTitleInBackground } from "@/lib/agent/conversations";
import { buildRetryPrompt, lastUserIndex, type ChatMessage, type Attachment } from "../messages";
import { viewOf, type AlternativesIndex } from "../alternatives";
import type { RunEvent } from "../run-events";
import type { ToolDeclaration } from "../tools";
import { applyRunEvent, getChatState, markRunStarting, setHistory, stampFeedbackLocal, restoreFeedbackLocal, reportChatError } from "./chat-store";
import {
  findSurfaceToolHandler,
  getActiveSurfaceToolDeclarations,
  onSurfaceToolsChanged,
  type FrontendToolHandler,
} from "./surface-tools";
import { getActiveSurfaceAgents, onSurfaceAgentsChanged, type SurfaceAgentEntry } from "./surface-agents";
import { noteRunFinished, noteRunStarted } from "./active-runs";
import { responseError } from "@/lib/http/response-error";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { chatWorkContext } from "./work-context";

export type { FrontendToolHandler };

// Handler STACKS, not single slots: several AssistantChatV2 embeds can be
// mounted at once (Chat app + Build Studio), each registering the same global
// tool names. With a plain Map the later mount overwrites the earlier one and
// its unmount deletes the entry outright — leaving the still-mounted chat with
// NO handler (its elicitation cards never appear). Dispatch uses the most
// recently registered handler; unregister removes only its own entry.
const handlers = new Map<string, FrontendToolHandler[]>();
const attached = new Set<string>(); // runIds with a live reader in THIS page

// Frontend tool_calls that arrived while NO handler was registered — e.g. the
// only chat window was minimized, which unmounts it (Window.tsx renders null)
// and unregisters its tools. Without this queue the call is dropped forever
// and the server waits out the full tool timeout. Entries are retried when a
// matching handler (re)registers and withdrawn when the run's stream shows
// the call was answered elsewhere or the run finished.
const unclaimedCalls = new Map<
  string,
  { runId: string; conversationId: string; event: Extract<RunEvent, { type: "tool_call" }> }
>();

function retryUnclaimedCalls(name?: string): void {
  for (const [callId, p] of [...unclaimedCalls]) {
    if (name && p.event.name !== name) continue;
    if (!handlers.get(p.event.name)?.length && !findSurfaceToolHandler(p.event.name)) continue;
    unclaimedCalls.delete(callId);
    dispatchFrontendCall(p.runId, p.conversationId, p.event);
  }
}

/** POST to the run; a failure throws with the server's own message. */
async function postToRun(runId: string, path: string, body: unknown): Promise<void> {
  const res = await fetch(`/api/assistant/runs/${encodeURIComponent(runId)}/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await responseError(res));
}

/** The conversation whose run this is, for reporting a failure where it shows. */
function conversationOfRun(runId: string): string | undefined {
  return runConversations.get(runId);
}
const runConversations = new Map<string, string>();

async function pushSurfaceTools(runId: string, declarations: ToolDeclaration[]): Promise<void> {
  await postToRun(runId, "surface-tools", { declarations });
}

// A window can open (and register its Tier 2 surface tools) DURING an active
// run — e.g. the agent calls ui_preview_open then wants ui_preview_generate in
// the same turn. surfaceTools is otherwise only read once, when a run starts,
// so without this the new tools wouldn't be callable until the conversation's
// NEXT run. Skip the push if the name set is unchanged (Build Studio
// re-registers on most content changes, not just window open/close).
// Window mount/unmount effects can fire several notifyChanged() calls back to
// back (e.g. React dev-mode double-invoke, or two windows registering within
// the same tick), racing the dispatch chain's own flush call below. A caller
// whose key matches one already "claimed" must await THAT push's promise, not
// return immediately — otherwise dispatchFrontendCall could post a tool's
// result (unblocking the server loop) before the matching push has actually
// reached the server, which is the one guarantee this function exists to give.
//
// A push that fails is reported and FORGOTTEN (the key is reset), so the next
// change or tool call pushes again; it never blocks the tool result that
// follows it — the run goes on, without the new window's tools.
let lastPushedSurfaceToolsKey = "";
let lastPushPromise: Promise<void> = Promise.resolve();
async function flushSurfaceTools(runId: string): Promise<void> {
  const declarations = getActiveSurfaceToolDeclarations();
  const key = declarations.map((d) => d.name).sort().join(",");
  if (key === lastPushedSurfaceToolsKey) {
    await lastPushPromise;
    return;
  }
  lastPushedSurfaceToolsKey = key;
  lastPushPromise = pushSurfaceTools(runId, declarations).then(undefined, (err: Error) => {
    if (lastPushedSurfaceToolsKey === key) lastPushedSurfaceToolsKey = "";
    reportRunError(runId, "Could not tell the run about this window's tools", err);
  });
  await lastPushPromise;
}

async function pushSurfaceAgents(runId: string, agents: SurfaceAgentEntry[]): Promise<void> {
  await postToRun(runId, "surface-agents", { agents });
}

// Mirrors flushSurfaceTools exactly (025-agent-delegation-v2, FR-010's
// "live-pushed mid-run"): a window can register its surface agent DURING an
// active run (e.g. ui_preview_open mounts UI Preview, which also registers
// its "Generative UI Agent"), so without this the new agent wouldn't be
// delegatable until the conversation's NEXT run.
let lastPushedSurfaceAgentsKey = "";
let lastAgentsPushPromise: Promise<void> = Promise.resolve();
async function flushSurfaceAgents(runId: string): Promise<void> {
  const agents = getActiveSurfaceAgents();
  const key = agents
    .map((a) => a.id)
    .sort()
    .join(",");
  if (key === lastPushedSurfaceAgentsKey) {
    await lastAgentsPushPromise;
    return;
  }
  lastPushedSurfaceAgentsKey = key;
  lastAgentsPushPromise = pushSurfaceAgents(runId, agents).then(undefined, (err: Error) => {
    if (lastPushedSurfaceAgentsKey === key) lastPushedSurfaceAgentsKey = "";
    reportRunError(runId, "Could not tell the run about this window's agent", err);
  });
  await lastAgentsPushPromise;
}

// Background path: something registers/unregisters surface tools with no
// tool call in flight (e.g. the user closes a window by hand mid-run).
onSurfaceToolsChanged(() => {
  for (const runId of attached) void flushSurfaceTools(runId);
  retryUnclaimedCalls();
});
onSurfaceAgentsChanged(() => {
  for (const runId of attached) void flushSurfaceAgents(runId);
});

export function registerFrontendTool(name: string, handler: FrontendToolHandler): () => void {
  const stack = handlers.get(name) ?? [];
  stack.push(handler);
  handlers.set(name, stack);
  retryUnclaimedCalls(name);
  return () => {
    const s = handlers.get(name);
    if (!s) return;
    const i = s.indexOf(handler);
    if (i >= 0) s.splice(i, 1);
    if (s.length === 0) handlers.delete(name);
  };
}

/** Deliver a frontend tool's result. A failure is reported: the run is left
 *  waiting for it until its tool timeout. */
async function postToolResult(runId: string, callId: string, toolName: string, result: string): Promise<void> {
  try {
    await postToRun(runId, "tool-results", { callId, result });
  } catch (err) {
    reportRunError(runId, `Could not deliver the result of ${toolName}`, err);
  }
}

function reportRunError(runId: string, what: string, err: unknown): void {
  const conversationId = conversationOfRun(runId);
  if (conversationId) reportChatError(conversationId, what, err);
  else console.error(`[chat] ${what}:`, err);
}

function dispatchFrontendCall(runId: string, conversationId: string, e: Extract<RunEvent, { type: "tool_call" }>) {
  const stack = handlers.get(e.name);
  const handler = (stack?.length ? stack[stack.length - 1] : undefined) ?? findSurfaceToolHandler(e.name);
  if (!handler) {
    // No handler mounted right now (e.g. every chat window is minimized).
    // Park the call — retried when a matching handler registers.
    unclaimedCalls.set(e.callId, { runId, conversationId, event: e });
    return;
  }
  // Arguments that are not JSON reach the handler as {}: the tool reports its
  // own validation error, which is what the model needs to see.
  const input = ((e.args ? parseJsonOrUndefined(e.args) : undefined) ?? {}) as Record<string, unknown>;
  void runToolHandler(e.name, ({ signal }) => handler(input, { signal, conversationId })).then(async (result) => {
    // Give a window this call may have just opened a couple of paints to
    // mount and register its surface tools, THEN sync — and post the tool's
    // own result only after that sync lands. Otherwise a tool that opens a
    // window (e.g. ui_preview_open) reports its result — unblocking the loop
    // for the next step — before the server ever learns the new window's
    // tools exist, and the very next step can't call them.
    await new Promise((r) => requestAnimationFrame(r));
    await new Promise((r) => requestAnimationFrame(r));
    await flushSurfaceTools(runId);
    await flushSurfaceAgents(runId);
    await postToolResult(runId, e.callId, e.name, result);
  });
}

/** Attach to a run's event stream and pump events into the store. Reconnects
 *  (with ?since=) while the run is still live; returns when run_finished (or
 *  the run is unknown/expired). Idempotent per page+run. */
export async function attachToRun(conversationId: string, runId: string): Promise<void> {
  if (attached.has(runId)) return;
  attached.add(runId);
  runConversations.set(runId, conversationId);
  try {
    for (;;) {
      const since = getChatState(conversationId).runId === runId ? getChatState(conversationId).lastSeq : 0;
      let finished = false;
      let sawEvent = false;
      // Only the CONNECTION is retried — a dropped stream, a server restarting
      // (5xx). An error in handling an event is a bug and propagates: retrying
      // it would loop forever and show nothing.
      try {
        const res = await reach(`/api/assistant/runs/${encodeURIComponent(runId)}/events?since=${since}`);
        if (res.status === 404) return; // expired from retention — history has the truth
        if (!res.ok || !res.body) throw new StreamDropped(`events stream: HTTP ${res.status}`);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read().then(undefined, (err: Error) => {
            throw new StreamDropped(err.message);
          });
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const event = parseJsonOrUndefined(line) as RunEvent | undefined;
            if (!event) {
              // The server only ever writes JSON lines; one that is not is a
              // protocol fault, and whatever it carried is lost — say so.
              reportChatError(conversationId, "A run event could not be read", new Error(line.slice(0, 200)));
              continue;
            }
            sawEvent = true;
            // Keepalive pings have no seq/runId — skip state application.
            if ((event as { type: string }).type === "ping") continue;
            applyRunEvent(conversationId, event);
            if (event.type === "tool_call" && event.execution === "frontend") {
              dispatchFrontendCall(runId, conversationId, event);
            }
            if (event.type === "tool_result" || event.type === "tool_cancelled") {
              unclaimedCalls.delete(event.callId); // answered elsewhere — stop waiting
            }
            if (event.type === "run_finished") {
              finished = true;
              // 049 FR-012: clear this conversation's running dot now rather
              // than up to one poll later.
              noteRunFinished(conversationId, runId);
              for (const [callId, p] of unclaimedCalls) {
                if (p.runId === runId) unclaimedCalls.delete(callId);
              }
              // Client-driven auto-titling: on a completed first exchange, name a
              // still-"New conversation" from its transcript. renameConversation
              // updates the sidebar store live (the server is the transcript
              // writer, so nothing else refreshes the title here).
              if (event.reason === "completed") {
                void maybeGenerateTitleInBackground(conversationId, getChatState(conversationId).messages);
              }
            }
          }
        }
      } catch (err) {
        if (!isConnectionFailure(err)) throw err;
      }
      if (finished) return;
      // Stream ended without run_finished: transient drop or server restart.
      // Back off briefly and re-attach from the last seen seq — unless the run
      // is known to be gone. A probe that cannot reach the server is not
      // "gone": keep following until it answers.
      await new Promise((r) => setTimeout(r, sawEvent ? 500 : 2000));
      let probe: { runId?: string | null };
      try {
        const res = await reach(`/api/assistant/runs?conversationId=${encodeURIComponent(conversationId)}`);
        if (!res.ok) throw new StreamDropped(`run probe: HTTP ${res.status}`);
        probe = (await res.json()) as { runId?: string | null };
      } catch (err) {
        if (isConnectionFailure(err)) continue;
        throw err;
      }
      if (probe.runId !== runId) return; // run is gone; nothing to tail
    }
  } catch (err) {
    reportChatError(conversationId, "Lost the live reply", err);
  } finally {
    attached.delete(runId);
  }
}

/** The server or the network did not deliver — worth reconnecting for. */
class StreamDropped extends Error {}

/** fetch(), with a network failure (fetch's TypeError) marked as a dropped
 *  connection AT THE CALL — so a TypeError from a bug anywhere else is never
 *  mistaken for one and retried forever. */
function reach(url: string): Promise<Response> {
  return fetch(url).then(undefined, (err: Error) => {
    throw new StreamDropped(err.message);
  });
}

function isConnectionFailure(err: unknown): boolean {
  return err instanceof StreamDropped;
}

/** Load the persisted transcript into the store (server-sanitized). A load
 *  that fails is reported and changes nothing — it used to become an EMPTY
 *  conversation, indistinguishable from a new one. Returns whether it loaded. */
export async function loadHistory(conversationId: string): Promise<boolean> {
  try {
    const res = await fetch(`/api/assistant/conversations/${encodeURIComponent(conversationId)}/messages`);
    if (!res.ok) throw new Error(await responseError(res));
    const data = (await res.json()) as { messages?: unknown; alternatives?: AlternativesIndex };
    if (!Array.isArray(data.messages)) throw new Error("the server sent no message list");
    setHistory(conversationId, data.messages as ChatMessage[], data.alternatives);
    return true;
  } catch (err) {
    reportChatError(conversationId, "Could not load this conversation", err);
    return false;
  }
}

/** Open a conversation: load history and re-attach to its active run, if any. */
export async function openConversation(conversationId: string): Promise<void> {
  if (!(await loadHistory(conversationId))) return;
  let probe: { runId?: string | null; agentId?: string };
  try {
    const res = await fetch(`/api/assistant/runs?conversationId=${encodeURIComponent(conversationId)}`);
    if (!res.ok) throw new Error(await responseError(res));
    probe = (await res.json()) as { runId?: string | null; agentId?: string };
  } catch (err) {
    reportChatError(conversationId, "Could not check for a reply in progress", err);
    return;
  }
  if (probe.runId) {
    markRunStarting(conversationId, probe.runId);
    noteRunStarted(conversationId, probe.runId, probe.agentId);
    void attachToRun(conversationId, probe.runId);
  }
}

export interface SendOptions {
  editOfMessageId?: string;
  surfaceTools?: ToolDeclaration[];
  attachments?: Attachment[];
  /** 049-chat-steering FR-002 — `"steer"` folds the message into the
   *  conversation's run if one is in flight instead of failing with 409, and
   *  behaves exactly like a normal send when the conversation is idle (FR-006).
   *  Omitting it keeps the historical behaviour, 409 and all (FR-007). */
  mode?: "steer";
}

/** Start a run for a user message (or an edit-resubmit) — or, with
 *  `mode: "steer"`, fold the message into the run already going. Resolves once
 *  the server has accepted it and this page is attached; the run itself is
 *  server-owned. */
export function sendMessage(
  conversationId: string,
  agentId: string,
  message: string,
  opts?: SendOptions,
): Promise<{ ok: true; steered: boolean } | { ok: false; error: string }> {
  return startRun(conversationId, agentId, message, opts);
}

/** Answer the conversation's last user message again (059 FR-023): the
 *  message is KEPT — id, content, time, attachments — and only its reply is
 *  replaced. No `message` is sent: one with the same text would be an EDIT,
 *  which deletes the user's message and appends a copy under a new id. */
export function regenerateReply(
  conversationId: string,
  agentId: string,
  userMessageId: string,
): Promise<{ ok: true; steered: boolean } | { ok: false; error: string }> {
  return startRun(conversationId, agentId, undefined, { editOfMessageId: userMessageId });
}

async function startRun(
  conversationId: string,
  agentId: string,
  message: string | undefined,
  opts?: SendOptions,
): Promise<{ ok: true; steered: boolean } | { ok: false; error: string }> {
  // Every currently-open app window contributes its surface tools automatically
  // (013-build-studio-agentic V2); `opts.surfaceTools` remains for a caller that
  // wants to add ad-hoc declarations without registering a window.
  const byName = new Map(getActiveSurfaceToolDeclarations().map((d) => [d.name, d]));
  for (const d of opts?.surfaceTools ?? []) byName.set(d.name, d);
  const surfaceTools = [...byName.values()];
  // Every currently-open app window's surface agent rides on the run start the
  // same way (025-agent-delegation-v2); mid-run registrations are covered by
  // flushSurfaceAgents above.
  const surfaceAgents = getActiveSurfaceAgents();
  // Spoken replies are asked for with the run itself (061 C-1), and the
  // conversation's messages are noted BEFORE it starts, so a reply that lands
  // quickly is still known to be this run's, not history.
  const speak = (getVoiceConfig()?.voiceOutput ?? "off") !== "off";
  const before = chatMessageIds(conversationId);
  // Where this conversation works (073) — Build Studio's selection — so the
  // run gets the method that governs it.
  const workContext = chatWorkContext(conversationId);

  const res = await fetch("/api/assistant/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      conversationId,
      agentId,
      message,
      editOfMessageId: opts?.editOfMessageId,
      surfaceTools: surfaceTools.length ? surfaceTools : undefined,
      surfaceAgents: surfaceAgents.length ? surfaceAgents : undefined,
      attachments: opts?.attachments,
      mode: opts?.mode,
      ...(speak ? { speak: true } : {}),
      ...(workContext ? { workContext } : {}),
    }),
  }).then(undefined, (e: Error) => e);
  if (res instanceof Error) return { ok: false, error: res.message };
  if (!res.ok) return { ok: false, error: await responseError(res) };
  const data = (await res.json()) as { runId?: string; steered?: boolean; claimId?: string | null; voice?: ConversationVoice | null; error?: string };
  if (!data.runId) return { ok: false, error: data.error ?? "the server started no run" };
  if (data.steered) {
    // The message joined a run that is ALREADY streaming into this store.
    // markRunStarting would reset the live projection (stream buffers, tool
    // cards, lastSeq) and the open stream would never replay what it wiped —
    // so for a steer we touch nothing: the server's `injected_message` event,
    // already on its way down the attached stream, is what renders it.
    // (Re-attach anyway for the window that did NOT start the run — FR-014.)
    void attachToRun(conversationId, data.runId);
    return { ok: true, steered: true };
  }
  markRunStarting(conversationId, data.runId);
  noteRunStarted(conversationId, data.runId, agentId);
  void attachToRun(conversationId, data.runId);
  // The desktop's one speaker speaks it — in this tab, which asked (061).
  // Only a CLAIMED run: no claim back means the server found voice output off,
  // and this page's copy of the setting is the stale one.
  if (data.claimId) {
    desktopSpeech().speak({ runId: data.runId, claimId: data.claimId, caller: "bos", source: chatStoreSource(conversationId, data.runId, before), voice: data.voice ?? null });
  }
  return { ok: true, steered: false };
}

/** Server-side stop for the conversation's active run. A stop the server did
 *  not accept is reported — the reply would otherwise keep coming while the
 *  Stop button (or a voice barge-in) looked like it worked. */
export async function stopRun(conversationId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const runId = getChatState(conversationId).runId;
  if (!runId) return { ok: true };
  try {
    const res = await fetch(`/api/assistant/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
    if (!res.ok) throw new Error(await responseError(res));
    return { ok: true };
  } catch (err) {
    reportChatError(conversationId, "Could not stop the reply", err);
    return { ok: false, error: (err as Error).message };
  }
}

/** Thumbs feedback: optimistic local stamp + server persistence (the client no
 *  longer writes the transcript). */
export async function sendFeedback(conversationId: string, messageId: string, rating: "up" | "down"): Promise<void> {
  const previous = getChatState(conversationId).messages.find((m) => m.id === messageId)?.feedback;
  stampFeedbackLocal(conversationId, messageId, rating);
  try {
    const res = await fetch(`/api/assistant/conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messageId, feedback: { rating, at: Date.now() } }),
    });
    if (!res.ok) throw new Error(await responseError(res));
  } catch (err) {
    // Not saved: the thumb must not stay lit.
    restoreFeedbackLocal(conversationId, messageId, previous);
    reportChatError(conversationId, "Could not save your rating", err);
  }
}

/** Delete the last turn (last user message + its responses). Server-owned
 *  transcript, so the server truncates and we reload the resulting history.
 *  Returns false if a run is active (the server rejects it with 409). */
export async function deleteLastTurn(conversationId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const res = await fetch(`/api/assistant/conversations/${encodeURIComponent(conversationId)}/messages`, {
    method: "DELETE",
  }).then(undefined, (e: Error) => e);
  if (res instanceof Error || !res.ok) {
    const error = res instanceof Error ? res.message : await responseError(res);
    reportChatError(conversationId, "Could not delete the last turn", new Error(error));
    return { ok: false, error };
  }
  const data = (await res.json()) as { messages?: ChatMessage[]; alternatives?: AlternativesIndex };
  // With the index (064 C-2): the turn before is the last again, its versions switchable.
  setHistory(conversationId, Array.isArray(data.messages) ? data.messages : [], data.alternatives);
  return { ok: true };
}

/** Make a kept version the last turn's reply (064). The page applies the
 *  server's answer — no optimistic switch, as Delete last turn — and a refusal
 *  (a run started meanwhile, another tab's stale view) is reported where the
 *  chat shows it. */
export function switchReply(conversationId: string, turnId: string, alternativeId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  return changeVersions(conversationId, "POST", { turnId, alternativeId }, "Could not switch to that version");
}

/** Delete one version of a reply (064 FR-010); the answer is applied as a switch's. */
export function deleteReplyVersion(conversationId: string, turnId: string, alternativeId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  return changeVersions(conversationId, "DELETE", { turnId, alternativeId }, "Could not delete that version");
}

async function changeVersions(
  conversationId: string,
  method: "POST" | "DELETE",
  body: { turnId: string; alternativeId: string },
  what: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const res = await fetch(`/api/assistant/conversations/${encodeURIComponent(conversationId)}/alternatives`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(await responseError(res));
    const data = (await res.json()) as { messages?: unknown; alternatives?: AlternativesIndex };
    if (!Array.isArray(data.messages)) throw new Error("the server sent no message list");
    setHistory(conversationId, data.messages as ChatMessage[], data.alternatives);
    return { ok: true };
  } catch (err) {
    reportChatError(conversationId, what, err);
    return { ok: false, error: (err as Error).message };
  }
}

/** The error card's Retry.
 *
 *  On a turn with kept versions it REGENERATES the reply (064 C-7): the user's
 *  message stays, and so do its versions. Without kept versions it is what it
 *  always was — an edit-resubmit of the last user message with a summary of
 *  the failed attempt (buildRetryPrompt), which cuts the message itself, and
 *  would cut every kept version with it. */
export function retryAfterError(
  conversationId: string,
  agentId: string,
  errorText: string,
): Promise<{ ok: true; steered: boolean } | { ok: false; error: string }> {
  const { messages, alternatives } = getChatState(conversationId);
  const at = lastUserIndex(messages);
  if (at === -1) return Promise.resolve({ ok: false, error: "there is no message to retry" });
  const turnId = messages[at].id;
  if (viewOf(messages, alternatives)[turnId]?.versions.length) return regenerateReply(conversationId, agentId, turnId);
  return sendMessage(conversationId, agentId, buildRetryPrompt(messages, errorText), { editOfMessageId: turnId });
}
