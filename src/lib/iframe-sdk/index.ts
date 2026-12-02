// The BrowserOS iframe SDK (028). Runs INSIDE an installed/marketplace app's
// sandboxed iframe; bundled to /__bos/sdk.js by the route (esbuild, IIFE).
//
// It gives apps a promise-based API over the postMessage broker in
// IframeApp.tsx. Only capabilities granted in the app's manifest are honoured by
// the parent; ungranted calls reject. This module is the SINGLE channel an
// opaque-origin app has to BOS (028 sandbox), so it is deliberately small and
// dependency-free. NOT server-only — it is browser code.

import { decodeWindowName, encodeWindowName, parseWindowOpen, type WindowLaunch } from "../../os/window-open";
import { parseSurfaceOpen } from "../../os/surface-open";
import { currentParams } from "../voice/voice-check";
import type { VoiceParamSpec } from "../voice/types";

interface BosResponse {
  __bos_response?: true;
  seq: number;
  result?: unknown;
  error?: string;
  /** The error's name, when the parent sends one (067). */
  errorName?: string;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

/** One run event pushed by the parent (040-assistant-broker-capability). This is
 *  the ONE unsolicited parent→child message: it carries no `seq` correlation
 *  because it answers no call. The event is the server's own RunEvent, relayed
 *  verbatim — `{seq, ts, runId, type, ...}`. Typed loosely here to keep the SDK
 *  dependency-free (it must not import BOS's server types). */
interface BosRunEventMessage {
  __bos_event?: true;
  runId: string;
  event: { seq: number; type: string; [key: string]: unknown };
}

/** Options for `assistant.startRun` — mirrors POST /api/assistant/runs. */
interface StartRunOptions {
  conversationId: string;
  agentId: string;
  /** What the user said. Absent for a Regenerate, a Continue or a draft. */
  message?: string;
  /** Regenerate (059 FR-023): the id of the conversation's LAST user message,
   *  with no `message`, answers that message again — the old reply is
   *  replaced. With a `message`, it is an edit-and-resubmit. */
  editOfMessageId?: string;
  /** 059 FR-022. `"continue"` extends the last assistant reply instead of
   *  answering; `"draft"` produces text and persists NOTHING (the run's
   *  `text_delta` events are the only copy). */
  generation?: "continue" | "draft";
  /** For a `draft`: what to write, when there is no user message to answer. */
  instruction?: string;
  /** 059 FR-024: a stopped reply keeps the text it had written. */
  keepPartialOnStop?: boolean;
  /** 061: have BOS speak this run's replies (needs the "voice" capability
   *  too). Asked WITH the run, so a reply cannot finish before the request
   *  arrives. With voice output off, nothing is spoken. */
  speak?: boolean;
  /** Tools the app implements locally. They ride the run start, exactly as a
   *  direct-HTTP caller's would, and arrive back as `tool_call` events with
   *  `execution: "frontend"` for the app to execute and answer. */
  surfaceTools?: { name: string; description: string; parameters: Record<string, unknown> }[];
  attachments?: unknown[];
}

type RunEventCallback = (event: { seq: number; type: string; [key: string]: unknown }) => void;

/** One service-socket event pushed by the parent (service-socket-broker.ts) —
 *  unsolicited, like a run event, and correlated by the child-chosen socketId. */
interface BosSocketMessage {
  __bos_socket?: true;
  socketId: string;
  type: "open" | "message" | "error" | "close";
  data?: unknown;
  code?: number;
  reason?: string;
  wasClean?: boolean;
}

/** One of the app's own plugin's events, pushed by the parent (057 FR-020). */
interface BosPluginEventMessage {
  __bos_plugin_event?: true;
  kind: string;
  seq?: number;
  event?: unknown;
  missed?: number | null;
  epoch?: string;
  error?: string;
}

type BosSocketEventType = "open" | "message" | "error" | "close";
type BosSocketListener = (event: { type: string; data?: unknown; code?: number; reason?: string; wasClean?: boolean; message?: string }) => void;

/** The WebSocket-shaped handle `services.connect` returns. The socket itself
 *  lives in the parent frame; this relays to it. */
interface BosSocket {
  readonly CONNECTING: 0;
  readonly OPEN: 1;
  readonly CLOSING: 2;
  readonly CLOSED: 3;
  readonly readyState: number;
  onopen: BosSocketListener | null;
  onmessage: BosSocketListener | null;
  onerror: BosSocketListener | null;
  onclose: BosSocketListener | null;
  send: (data: string | ArrayBuffer | ArrayBufferView | Blob) => void;
  close: (code?: number, reason?: string) => void;
  addEventListener: (type: BosSocketEventType, listener: BosSocketListener) => void;
  removeEventListener: (type: BosSocketEventType, listener: BosSocketListener) => void;
}

interface BosApi {
  /** A file or event BOS hands THIS app while it is running (086 FR-017) — in
   *  place of launching another window. Only an app whose app.json sets
   *  `opensInRunningWindow: true` is ever handed one. `params` is the launch
   *  contract: `{ path, action, … }` for a file (the same fields an app reads from
   *  `bosFile*` on launch), `{ event: { id, type, seq }, handler }` for an event.
   *  Opens that arrived before you registered are delivered now, in order. Returns
   *  the unsubscribe. An app that sets the flag and never registers is reported. */
  onOpen: (cb: (params: Record<string, unknown>) => void) => () => void;
  fs: {
    list: (path: string) => Promise<unknown>;
    read: (path: string) => Promise<unknown>;
    write: (path: string, content: string) => Promise<unknown>;
    delete: (path: string) => Promise<unknown>;
  };
  settings: {
    get: () => Promise<unknown>;
    /** Open Settings at a page (068): `tab` is its id (a config namespace —
     *  the Agents tab is "assistant"), and where the tab has them a `section`
     *  and an `item` (an agent id). No capability needed. A page that does not
     *  exist is refused, `err.name === "SettingsLinkRefusedError"`, and nothing
     *  opens; on an older BOS it is refused `Capability "settings:open" not
     *  granted` — name the page in text instead. */
    open: (link: { tab: string; section?: string; item?: string }) => Promise<{ ok: true }>;
  };
  window: {
    /** Requires the "window:title" capability. */
    setTitle: (title: string) => Promise<unknown>;
    /** Open — or bring forward — this app's own window `key` (069): 1–32
     *  characters of a-z, 0-9 and "-", starting with a letter or digit. No
     *  capability needed; a `title` needs "window:title". A key already open
     *  is REUSED: its params replaced (told to it by `onParams`, without a
     *  reload), brought to the front, its size and place as the user left
     *  them — `{ reused: true }`. A new one opens beside this window when the
     *  desktop has room, at `size` clamped to the desktop. `params` are plain
     *  JSON of at most 16 KB: say WHAT to show; the window fetches it itself.
     *  At most 4 keyed windows per app. A refusal rejects with
     *  `err.name === "WindowOpenRefusedError"` and its cause (a title without
     *  the grant: `Capability "window:title" not granted`). Feature-detect with
     *  `typeof __bos.window.open === "function"`. */
    open: (req: { key: string; params?: Record<string, unknown>; title?: string; size?: { width: number; height: number } }) => Promise<{ reused: boolean }>;
    /** This window's key — or null for a window the user or BOS opened. */
    readonly key: string | null;
    /** This window's params as given last (a fresh copy), or null for a window
     *  without a key. The same after a reload of this frame. */
    params: () => Record<string, unknown> | null;
    /** New params for THIS window (it was asked for again), in order. Returns
     *  the unsubscribe. A listener added late reads the current ones with
     *  `params()`. BOS keeps this window's launch state in its `window.name`:
     *  an app must not set `window.name`. */
    onParams: (cb: (params: Record<string, unknown>) => void) => () => void;
  };
  surface: {
    /** Show the user an A2UI surface, rendered by BOS with its own catalog, in
     *  a BOS window named for this app (Workflows US24). `operations` are A2UI
     *  v0.9 operations with a `createSurface` (what `/api/a2ui` returns), at most
     *  256 KB as JSON; `key` names the surface (the window-key rule) — asking
     *  for a key that is open brings it forward, and the earlier call rejects
     *  `SurfaceReplacedError`. Resolves `{ values, context }` when the user
     *  submits: the surface's whole data model and the submitting action's
     *  context. Rejects `SurfaceClosedError` when the user closes it unsent, and
     *  `SurfaceOpenRefusedError` for a request BOS cannot show. No capability
     *  needed. If this window closes first, the surface waits for any window of
     *  this app to ask for the same key again. */
    open: (req: { key: string; operations: Record<string, unknown>[]; title?: string }) => Promise<{ values: unknown; context: Record<string, unknown> }>;
  };
  notify: (message: string, opts?: Record<string, unknown>) => Promise<unknown>;
  /** Requires the "services:read" capability. */
  services: {
    /** A service's config files + runtime state (e.g. its bound port), for
     *  apps bundled with their own service (e.g. Terminal) that need to find
     *  where it's listening. */
    getConfig: (id: string) => Promise<unknown>;
    /** `{ service: { state, boundPort, ... } }` — the status-check
     *  counterpart to getConfig (e.g. "is my own service actually running?"). */
    status: (id: string) => Promise<unknown>;
    /** Proxy an HTTP call to a service's own REST bridge (list/create/run/...).
     *  The ONLY channel an opaque-origin app has to actually INVOKE a service's
     *  API, not just read its config — a direct fetch() to the service's own
     *  port/path fails the same no-CORS way services:getConfig's direct path
     *  does. Resolves with the parsed JSON body; throws (with the service's own
     *  error message when available) on a non-2xx response. */
    call: (id: string, path: string, init?: { method?: string; body?: unknown }) => Promise<unknown>;
    /** Open a WebSocket to the service's own socket (`wsPath`), behaving like
     *  `new WebSocket(url)`. Use this, never a direct `new WebSocket(...)`: an
     *  opaque-origin app's own socket is cross-site, so the browser sends it
     *  without the user's session cookie and an authenticating front door
     *  (Bastion) refuses it. The parent frame opens this one, with the cookie.
     *  A refused open (capability not granted, service not running) fires
     *  `error` — whose `message` says why — then `close` with code 1006. */
    connect: (id: string) => BosSocket;
  };
  /** Per-app persistent key/value store (requires the "storage" capability).
   *  Also backs the localStorage/sessionStorage shim. */
  storage: {
    get: (key: string) => Promise<string | null>;
    set: (key: string, value: string) => Promise<unknown>;
    remove: (key: string) => Promise<unknown>;
    keys: () => Promise<string[]>;
  };
  /** Drive the BOS assistant (requires the "assistant" capability, which is
   *  grantable only if this app's app.json declares it — 040). Every method
   *  resolves with the equivalent HTTP API's response body; on an API error the
   *  body carries `error` and `status` instead of throwing, so structured
   *  detail (e.g. a 409's `activeRunId`) survives. An UNGRANTED call rejects.
   *  See docs/dev/assistant/assistant-broker.md. */
  assistant: {
    /** GET /api/assistant/agent — `{agents, catalog}`. */
    listAgents: () => Promise<unknown>;
    /** Start a run; resolves with `{runId}` (or `{error, status, activeRunId?}`). */
    startRun: (opts: StartRunOptions) => Promise<unknown>;
    /** Subscribe to a run's events. The parent replays anything this app has not
     *  seen yet (tracked per run, so a dropped listener resumes exactly where it
     *  left off) and then streams live. Returns an unsubscribe function. */
    onRunEvent: (runId: string, cb: RunEventCallback) => () => void;
    /** Answer a frontend `tool_call`. First claim wins, server-side. */
    postToolResult: (runId: string, callId: string, result: string) => Promise<unknown>;
    /** The conversation's active run, if any — the reconnect probe. */
    getActiveRun: (conversationId: string) => Promise<unknown>;
    /** Server-side stop. Idempotent. */
    cancelRun: (runId: string) => Promise<unknown>;
  };
  /** Talk to this app's OWN item's plugin (requires the "plugin" capability,
   *  grantable only if this app's app.json declares it — 057). The parent frame
   *  performs the request against /api/plugin/<this app's id>/<path>: a path
   *  that would reach anything else is refused. Resolves with the status, the
   *  content type and the body (parsed JSON, else an ArrayBuffer); a non-2xx
   *  answer rejects with the plugin's own error — named `NotFoundError` for a
   *  404, so an app can tell "that is gone" from a failure. */
  plugin: {
    call: (
      path: string,
      init?: { method?: string; query?: Record<string, string>; body?: unknown; contentType?: string },
    ) => Promise<{ status: number; contentType: string; body: unknown }>;
    /** Hear the plugin's events (`sdk.events.emit` on the server), in order,
     *  each once. The frame keeps its cursor: subscribing again resumes after
     *  the last event it heard, unless `since` says where to start (0: all the
     *  server still holds — at most 2,000 events or 1 MB). `gap` says how many
     *  were dropped before this frame read them; `reset` that BOS restarted and
     *  the events start over; `error` that the subscription failed, with the
     *  cause — it is over, and subscribing again tries afresh. Returns the
     *  unsubscribe. */
    subscribe: (cb: (e: PluginEvent) => void, opts?: { since?: number }) => () => void;
  };
  /** This app's own speech (requires the "voice" capability, grantable only if
   *  this app's app.json declares it — 061). A run is spoken by starting it
   *  with `assistant.startRun({ speak: true })`; it is spoken by the desktop,
   *  in order after anything already speaking, and goes on if this window
   *  closes. */
  voice: {
    /** Stop this app's speech — what plays and what waits. Never another
     *  app's, nor the Assistant's. */
    stop: () => Promise<unknown>;
    /** Follow this app's speech — whether it is speaking, which run and
     *  message, a failure with the engine's own message — and the voice output
     *  switch (`output`), wherever it is changed. Returns the unsubscribe. */
    onState: (cb: (state: VoiceState) => void) => () => void;
    /** The ONE voice output setting — "off", "audio" or "avatar" — read… */
    getOutput: () => Promise<string>;
    /** …and changed: everywhere, the Assistant's speaker button included. */
    setOutput: (mode: "off" | "audio" | "avatar") => Promise<string>;
    /** The voices of every engine that takes one — or of `engine` (066):
     *  `[{ engine, displayName, params, canList, canClone, canDelete,
     *  voices?: [{ id, label, default?, cloned?, reference? }], error? }]`. */
    listVoices: (engine?: string) => Promise<unknown[]>;
    /** This app's conversation's voice, or null (the global voice). */
    getConversationVoice: (conversationId: string) => Promise<unknown>;
    /** Give this app's conversation a voice `{ engine, id, params? }` — its
     *  replies are spoken in it, by its engine — or clear it with null. */
    setConversationVoice: (conversationId: string, voice: { engine: string; id: string; params?: Record<string, number | boolean | string> } | null) => Promise<unknown>;
    /** Clone a voice from a recording in Files (`audio.path`, needs
     *  "fs:read"), or from its bytes — an ArrayBuffer, typed array or Blob —
     *  saved to `audio.path` first (needs "fs:read" and "fs:write"). Answers
     *  `{ engine, id, label }`; the engine's refusal in its own words. */
    createVoice: (opts: {
      engine: string;
      label: string;
      transcript: string;
      audio: { path: string; bytes?: ArrayBuffer | ArrayBufferView | Blob; mimeType?: string };
    }) => Promise<unknown>;
    /** Delete a voice this app cloned. */
    deleteVoice: (engine: string, id: string) => Promise<unknown>;
    /** Speak a short sample (≤ 300 characters) in a voice through the desktop
     *  speaker, after whatever is already speaking (066 FR-015) — whether or
     *  not voice output is on: that switch is about conversations. */
    preview: (voice: { engine: string; id: string; params?: Record<string, number | boolean | string> }, text: string) => Promise<unknown>;
    /** Speak again a reply already in one of THIS app's conversations (061
     *  FR-018): the reply as stored — its text and cues — in the conversation's
     *  voice, read as the user's Speak setting says; after whatever is already
     *  speaking (stop first to interrupt your own), whether or not voice output
     *  is on. Refused by name: another owner's conversation, no such message,
     *  not a reply, nothing to say. */
    speak: (opts: { conversationId: string; messageId: string }) => Promise<unknown>;
    /** What Settings → Voice speaks with (067): `{ engine, engineLabel,
     *  voice: { id, label } | null, cues: string[], error? }` — the engine and
     *  its default voice, which a conversation with no voice of its own uses. */
    getSettingsVoice: () => Promise<unknown>;
    /** Have BOS record a voice reference from the microphone (067 FR-007): the
     *  browser asks the user once, for BOS; the desktop shows "Recording for
     *  <this app>" with a Stop while it records. Ends at `maxSeconds` (an
     *  integer 1–60), or at `stopRecording()` or the pill's Stop, and answers
     *  `{ audio: ArrayBuffer (WAV), mimeType: "audio/wav", durationMs }` —
     *  save and clone it with `createVoice({ audio: { path, bytes: audio } })`.
     *  Refusals reject with `err.name`: "MicrophoneRefusedError",
     *  "MicrophoneUnavailableError", "RecordingBusyError", "RecordingEmptyError",
     *  "RecordingRequestError". */
    record: (opts: { maxSeconds: number }) => Promise<{ audio: ArrayBuffer; mimeType: string; durationMs: number }>;
    /** End this app's recording now; its `record()` answers what was recorded. */
    stopRecording: () => Promise<unknown>;
    /** What is said in a recording, by BOS's speech recognition (066 FR-018):
     *  its bytes — an ArrayBuffer, typed array or Blob, e.g. what `record()`
     *  answers — or a recording in Files by its path (needs "fs:read"). Answers
     *  `{ text }`. With no STT URL in Settings → Voice it rejects with
     *  `err.name === "SttNotConfiguredError"` — show nothing then; any other
     *  rejection is a failure, in its own words. Absent on an older BOS. */
    transcribe: (audio: { bytes: ArrayBuffer | ArrayBufferView | Blob; mimeType?: string } | { path: string }) => Promise<{ text: string }>;
    /** A stored voice's `params` in TODAY's form (070 FR-018): a value an
     *  engine accepts only in a parameter's earlier form (`specs`' `earlier`,
     *  as `listVoices` answers them) is mapped to today's; anything else is
     *  left as it is. BOS's own function — synchronous, no capability. */
    currentParams: (params: Record<string, number | boolean | string>, specs: unknown[]) => Record<string, number | boolean | string>;
  };
}

/** `output`: the ONE voice output switch as it is now — pushed again when it
 *  changes anywhere (the Assistant's speaker button included), so an app's
 *  own button never shows a stale state. */
type VoiceState = {
  /** A clip of this app's is playing now. */
  speaking: boolean;
  /** This app has speech playing OR waiting — what `stop()` would silence
   *  (061 FR-021a). Absent on an older BOS. */
  pending?: boolean;
  runId?: string;
  messageId?: string;
  error?: string;
  /** `error` is about the conversation's VOICE — its engine is gone, or takes
   *  no voice (066 C-3) — not a fault of the engine. */
  voiceFailure?: true;
  output?: "off" | "audio" | "avatar";
  /** Whose speech the failure was — the run and message that failed. `runId`
   *  and `messageId` name only what is playing now. */
  failedRunId?: string;
  failedMessageId?: string;
};

type PluginEvent = { kind: "event" | "gap" | "reset" | "error"; seq?: number; event?: unknown; missed?: number | null; error?: string };

type BosWindow = Window & { __bos?: BosApi };

(function install(): void {
  const w = window as BosWindow;
  if (w.__bos) return;
  // No parent frame, no broker. The /apps/<id>/ route inlines this SDK into
  // every serve of an app — including a page opened in its own tab (the
  // ServiceCard's "Open App") — and there `window.parent === window`, so every
  // call would be posted to this page itself and hang forever unanswered.
  // Absent is the honest answer, and the one apps already branch on: such a
  // page is same-origin, so it reaches BOS directly.
  if (window.parent === window) return;

  let seq = 0;
  const pending = new Map<number, Pending>();

  window.addEventListener("message", (e: MessageEvent) => {
    const d = e.data as BosResponse | null;
    if (!d || d.__bos_response == null) return;
    const p = pending.get(d.seq);
    if (!p) return;
    pending.delete(d.seq);
    // The error keeps its name (067 ADR-10): an app tells a refused
    // microphone from a busy one by `err.name`. An older parent sends none.
    if (d.error) p.reject(Object.assign(new Error(d.error), d.errorName ? { name: d.errorName } : {}));
    else p.resolve(d.result);
  });

  function call(method: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const s = ++seq;
      pending.set(s, { resolve, reject });
      window.parent.postMessage({ __bos_call: true, seq: s, method, params }, "*");
    });
  }

  // --- Assistant run events (040-assistant-broker-capability) ---------------
  //
  // The parent owns the run's NDJSON stream (an opaque-origin app can't open one)
  // and pushes each event in as an unsolicited `__bos_event` message. We keep the
  // last-seen seq per run so a re-subscribe resumes at the right cursor; a full
  // reload wipes this map back to 0, which is exactly the signal the parent uses
  // to replay from the server's authoritative log instead of its own cache.
  const runListeners = new Map<string, Set<RunEventCallback>>();
  const runCursors = new Map<string, number>();

  window.addEventListener("message", (e: MessageEvent) => {
    const d = e.data as BosRunEventMessage | null;
    if (!d || d.__bos_event !== true || typeof d.runId !== "string" || !d.event) return;
    const event = d.event;
    if (typeof event.seq === "number") {
      const seen = runCursors.get(d.runId) ?? 0;
      // Ordering is guaranteed by the parent's single tail + FIFO postMessage;
      // this guard just makes a redundant push (a re-attach race) idempotent.
      if (event.seq <= seen) return;
      runCursors.set(d.runId, event.seq);
    }
    for (const cb of [...(runListeners.get(d.runId) ?? [])]) invokeListener(cb, event);
  });

  /** Run an app's listener the way a browser runs an event handler: one that
   *  throws is reported to the console and does not stop the others. */
  function invokeListener<E>(fn: (event: E) => void, event: E): void {
    try {
      fn(event);
    } catch (err) {
      console.error(err);
    }
  }

  /** The attach to a run's events failed — rejected (e.g. the capability is not
   *  granted) or ANSWERED with an error reply (`{error:"unknown run"}`), which
   *  resolves and no catch would ever see. The listeners get an SDK-local
   *  `attach_error` event with the cause instead of silence (055 FR-009). The
   *  entry is dropped first, so subscribing again makes a fresh attach; `seq: 0`
   *  leaves the run's cursor alone. */
  function attachFailed(runId: string, error: string, status?: unknown): void {
    const listeners = [...(runListeners.get(runId) ?? [])];
    runListeners.delete(runId);
    const event = { seq: 0, type: "attach_error", runId, error, ...(typeof status === "number" ? { status } : {}) };
    for (const cb of listeners) invokeListener(cb, event);
  }

  function onRunEvent(runId: string, cb: RunEventCallback): () => void {
    let set = runListeners.get(runId);
    const fresh = !set;
    if (!set) {
      set = new Set<RunEventCallback>();
      runListeners.set(runId, set);
    }
    set.add(cb);
    // One attach per run — the parent holds one tail per run, so asking twice
    // buys nothing and a second replay would duplicate events.
    if (fresh) {
      call("assistant:events-attach", { runId, since: runCursors.get(runId) ?? 0 }).then(
        (reply) => {
          const r = reply as { error?: unknown; status?: unknown } | null;
          if (r && typeof r.error === "string") attachFailed(runId, r.error, r.status);
        },
        (err: Error) => attachFailed(runId, err.message),
      );
    }
    return () => {
      const s = runListeners.get(runId);
      if (!s) return;
      s.delete(cb);
      if (s.size === 0) runListeners.delete(runId);
    };
  }

  // --- The app's own plugin's events (057 FR-020) --------------------------
  //
  // The parent holds the one NDJSON tail for this app and pushes each event in
  // as an unsolicited `__bos_plugin_event` message, past this window's cursor.
  // We keep the cursor and the epoch for this frame, so subscribing again
  // resumes where it left off — and an `error` push or a refused subscribe
  // reaches the callbacks with its cause instead of silence (as 055 fixed
  // onRunEvent's attach).
  const pluginListeners = new Set<(e: PluginEvent) => void>();
  let pluginCursor = 0;
  let pluginEpoch: string | undefined;

  function pluginSubscriptionEnded(error: string): void {
    const listeners = [...pluginListeners];
    pluginListeners.clear();
    for (const cb of listeners) invokeListener(cb, { kind: "error", error });
  }

  window.addEventListener("message", (e: MessageEvent) => {
    const d = e.data as BosPluginEventMessage | null;
    if (!d || d.__bos_plugin_event !== true || pluginListeners.size === 0) return;
    if (typeof d.epoch === "string") pluginEpoch = d.epoch;
    let event: PluginEvent;
    switch (d.kind) {
      case "event":
        if (typeof d.seq !== "number" || d.seq <= pluginCursor) return;
        pluginCursor = d.seq;
        event = { kind: "event", seq: d.seq, event: d.event };
        break;
      case "gap":
        event = { kind: "gap", missed: d.missed ?? null };
        break;
      case "reset":
        pluginCursor = 0;
        event = { kind: "reset" };
        break;
      case "error":
        pluginSubscriptionEnded(d.error ?? "the plugin's event stream was refused");
        return;
      default:
        return;
    }
    for (const cb of [...pluginListeners]) invokeListener(cb, event);
  });

  function unsubscribePluginEvents(): void {
    call("plugin:unsubscribe", {}).then(undefined, (err: Error) => console.warn("plugin events: unsubscribe failed", err));
  }

  // A reload of this frame keeps the window, and its subscription with it; drop
  // it on the way out so the parent's tail can stop. The next document
  // subscribes afresh.
  window.addEventListener("pagehide", () => {
    if (pluginListeners.size === 0) return;
    pluginListeners.clear();
    unsubscribePluginEvents();
  });

  function subscribePluginEvents(cb: (e: PluginEvent) => void, opts?: { since?: number }): () => void {
    const fresh = pluginListeners.size === 0;
    pluginListeners.add(cb);
    // One subscription per frame: the parent pushes to the window, not to a
    // callback, so a second callback shares the first one's stream.
    if (fresh) {
      if (opts?.since !== undefined) pluginCursor = opts.since;
      const params = { since: pluginCursor, ...(pluginEpoch !== undefined && opts?.since === undefined ? { epoch: pluginEpoch } : {}) };
      call("plugin:subscribe", params).then(undefined, (err: Error) => pluginSubscriptionEnded(err.message));
    }
    return () => {
      if (!pluginListeners.delete(cb) || pluginListeners.size > 0) return;
      unsubscribePluginEvents();
    };
  }

  // --- This app's speech (061) ----------------------------------------------
  //
  // One subscription per frame, shared by every listener; the parent pushes
  // `__bos_voice_state` as this app's speech starts, stops or fails.
  const voiceListeners = new Set<(s: VoiceState) => void>();

  window.addEventListener("message", (e: MessageEvent) => {
    const d = e.data as { __bos_voice_state?: true; state?: VoiceState } | null;
    if (!d || d.__bos_voice_state !== true || !d.state) return;
    for (const cb of [...voiceListeners]) invokeListener(cb, d.state);
  });

  function onVoiceState(cb: (s: VoiceState) => void): () => void {
    const fresh = voiceListeners.size === 0;
    voiceListeners.add(cb);
    if (fresh) {
      // A refusal (no "voice" grant) is told to the listeners with its cause,
      // and ends the subscription — never a silence that looks like "idle".
      call("voice:subscribe", {}).then(undefined, (err: Error) => {
        const listeners = [...voiceListeners];
        voiceListeners.clear();
        for (const l of listeners) invokeListener(l, { speaking: false, error: err.message });
      });
    }
    return () => {
      if (!voiceListeners.delete(cb) || voiceListeners.size > 0) return;
      call("voice:unsubscribe", {}).then(undefined, (err: Error) => console.warn("voice: unsubscribe failed", err));
    };
  }

  // --- Service sockets (service-socket-broker.ts) ---------------------------
  //
  // The socket lives in the parent; each handle here is a relay keyed by an id
  // WE choose, registered before the open call goes out, so no event can
  // arrive for an id this frame doesn't know.
  const sockets = new Map<string, (m: BosSocketMessage) => void>();

  window.addEventListener("message", (e: MessageEvent) => {
    const d = e.data as BosSocketMessage | null;
    if (!d || d.__bos_socket !== true || typeof d.socketId !== "string") return;
    sockets.get(d.socketId)?.(d);
  });

  // A reload of this frame keeps the window, so the parent would keep this
  // document's sockets open until the window closed. Close them on the way out.
  // Fire-and-forget by necessity: this document is gone before any reply.
  // 1000, not 1001: a script may not send "going away" (see assertCloseArgs).
  window.addEventListener("pagehide", () => {
    for (const id of sockets.keys()) void call("services:socket-close", { socketId: id, code: 1000, reason: "page unloaded" });
  });

  // What WebSocket.close() refuses, refused the same way (WHATWG WebSockets):
  // a script may close only with 1000 or 3000-4999, and a reason of at most
  // 123 UTF-8 bytes. The parent's real socket would throw these too — after
  // this handle had already gone CLOSING and reported a 1006 close.
  function assertCloseArgs(code: number | undefined, reason: string | undefined): void {
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
      throw new DOMException(`The close code must be either 1000, or between 3000 and 4999. ${code} is neither.`, "InvalidAccessError");
    }
    if (reason !== undefined && new TextEncoder().encode(reason).length > 123) {
      throw new DOMException("The close reason must not be greater than 123 UTF-8 bytes.", "SyntaxError");
    }
  }

  let socketSeq = 0;

  function connect(id: string): BosSocket {
    const socketId = `s${++socketSeq}-${Math.random().toString(36).slice(2, 10)}`;
    const listeners = new Map<BosSocketEventType, Set<BosSocketListener>>();
    let readyState = 0;

    const emit = (type: BosSocketEventType, event: Parameters<BosSocketListener>[0]) => {
      const handler = sock[`on${type}` as "onopen"];
      // Same as a browser: a throwing handler is reported, not fatal to the others.
      for (const fn of [handler, ...(listeners.get(type) ?? [])]) if (fn) invokeListener(fn, event);
    };
    const finish = (code: number, reason: string, wasClean: boolean) => {
      if (readyState === 3) return;
      readyState = 3;
      sockets.delete(socketId);
      emit("close", { type: "close", code, reason, wasClean });
    };

    const sock: BosSocket = {
      CONNECTING: 0,
      OPEN: 1,
      CLOSING: 2,
      CLOSED: 3,
      get readyState() {
        return readyState;
      },
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send(data) {
        if (readyState !== 1) throw new Error("InvalidStateError: the socket is not open");
        void call("services:socket-send", { socketId, data }).catch((err: Error) => {
          emit("error", { type: "error", message: err.message });
        });
      },
      close(code, reason) {
        assertCloseArgs(code, reason);
        if (readyState >= 2) return;
        readyState = 2;
        // After the open settles, never alongside it: a close that overtook an
        // in-flight open would find nothing to close, and the parent would then
        // open a socket nobody holds. (A refused open has already finished.)
        void opened.then(() => {
          if (readyState === 3) return;
          return call("services:socket-close", { socketId, code, reason }).then(undefined, (err: Error) => {
            // The parent no longer has it — it closed under us. Closed either way.
            finish(1006, err.message, false);
          });
        });
      },
      addEventListener(type, listener) {
        let set = listeners.get(type);
        if (!set) listeners.set(type, (set = new Set()));
        set.add(listener);
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener);
      },
    };

    sockets.set(socketId, (m) => {
      if (m.type === "open") {
        if (readyState === 0) readyState = 1;
        emit("open", { type: "open" });
      } else if (m.type === "message") {
        emit("message", { type: "message", data: m.data });
      } else if (m.type === "error") {
        emit("error", { type: "error" });
      } else if (m.type === "close") {
        finish(m.code ?? 1006, m.reason ?? "", m.wasClean === true);
      }
    });

    const opened = call("services:socket-open", { id, socketId }).then(undefined, (err: Error) => {
      emit("error", { type: "error", message: err.message });
      finish(1006, err.message, false);
    });
    return sock;
  }

  // --- This window's launch state (069) -------------------------------------
  //
  // A window an app opened of itself (`window.open`) has a key and params.
  // The parent puts them in this frame's `window.name` when it creates the
  // frame — readable now, before the app draws — and pushes a reuse's new
  // params as `__bos_window_params`. Each newer set is written back into
  // `window.name`, which outlives a reload of this frame, so a reload starts
  // with the latest. A set pushed while this document was still loading
  // found no listener: the `window:state` catch-up below brings it.
  let launch: WindowLaunch | null = null;
  let launchDamaged = false;
  try {
    launch = decodeWindowName(window.name);
  } catch (err) {
    // An app overwrote BOS's state: said, and the parent's answer restores it.
    launchDamaged = true;
    console.error(`[bos] ${(err as Error).message}`, err);
  }
  const paramsListeners = new Set<(params: Record<string, unknown>) => void>();
  const copyParams = (p: Record<string, unknown>) => JSON.parse(JSON.stringify(p)) as Record<string, unknown>;

  function applyLaunch(next: { key?: unknown; seq?: unknown; params?: unknown } | null): void {
    if (!next || typeof next.key !== "string" || typeof next.seq !== "number" || typeof next.params !== "object" || next.params === null) return;
    // Only this window's, and only newer: a re-render's repeat, or an older
    // push overtaken by the catch-up, is not news.
    if (launch ? next.key !== launch.key || next.seq <= launch.seq : !launchDamaged) return;
    launch = { key: next.key, seq: next.seq, params: next.params as Record<string, unknown> };
    launchDamaged = false;
    window.name = encodeWindowName(launch);
    for (const cb of [...paramsListeners]) invokeListener(cb, copyParams(launch.params));
  }

  window.addEventListener("message", (e: MessageEvent) => {
    const d = e.data as { __bos_window_params?: true; key?: unknown; seq?: unknown; params?: unknown } | null;
    if (!d || d.__bos_window_params !== true) return;
    applyLaunch(d);
  });

  if (launch || launchDamaged) {
    call("window:state", {}).then(
      (state) => applyLaunch(state as { key?: unknown; seq?: unknown; params?: unknown } | null),
      (err: Error) => console.error("[bos] window: could not ask BOS for this window's params", err),
    );
  }

  // --- Opens handed to a running app (086 FR-017) ----------------------------
  //
  // The first `onOpen` says the page can take opens (`open:ready`); the parent then
  // delivers what is queued for this window, and every later open, as `__bos_open`
  // pushes. A reload says `open:release`, so opens wait for the next page.
  const openListeners = new Set<(params: Record<string, unknown>) => void>();
  let openReady = false;
  window.addEventListener("message", (e: MessageEvent) => {
    const d = e.data as { __bos_open?: true; params?: unknown } | null;
    if (!d || d.__bos_open !== true || typeof d.params !== "object" || d.params === null || Array.isArray(d.params)) return;
    for (const cb of [...openListeners]) invokeListener(cb, copyParams(d.params as Record<string, unknown>));
  });
  window.addEventListener("pagehide", () => {
    if (!openReady) return;
    call("open:release", {}).catch((err: Error) => console.error("[bos] open: could not release this page's opens", err));
  });
  function onOpen(cb: (params: Record<string, unknown>) => void): () => void {
    openListeners.add(cb);
    if (!openReady) {
      openReady = true;
      call("open:ready", {}).catch((err: Error) => console.error("[bos] open: BOS did not accept this page's onOpen", err));
    }
    return () => {
      openListeners.delete(cb);
    };
  }

  function onParams(cb: (params: Record<string, unknown>) => void): () => void {
    paramsListeners.add(cb);
    return () => {
      paramsListeners.delete(cb);
    };
  }

  /** A recording as postMessage carries it: an ArrayBuffer (066). Checked by
   *  tag, not `instanceof` — a buffer may come from another realm. */
  async function recordingBytes(b: ArrayBuffer | ArrayBufferView | Blob): Promise<ArrayBuffer> {
    if (Object.prototype.toString.call(b) === "[object ArrayBuffer]") return b as ArrayBuffer;
    if (ArrayBuffer.isView(b)) return new Uint8Array(b.buffer, b.byteOffset, b.byteLength).slice().buffer;
    if (typeof (b as Blob).arrayBuffer === "function") return (b as Blob).arrayBuffer();
    throw new Error("audio.bytes must be an ArrayBuffer, a typed array or a Blob");
  }

  // A reload of this frame keeps the window, so the parent would go on
  // answering this page's surface calls into nothing. Let go of them on the
  // way out: the surfaces wait, with the user's input, for the next page to ask.
  let surfacesAsked = false;
  window.addEventListener("pagehide", () => {
    if (!surfacesAsked) return;
    call("surface:release", {}).catch((err: Error) => console.error("[bos] surface: could not release this page's surfaces", err));
  });

  w.__bos = {
    onOpen,
    fs: {
      list: (path) => call("fs:list", { path }),
      read: (path) => call("fs:read", { path }),
      write: (path, content) => call("fs:write", { path, content }),
      delete: (path) => call("fs:delete", { path }),
    },
    settings: {
      get: () => call("settings:get", {}),
      open: (link) => call("settings:open", link) as Promise<{ ok: true }>,
    },
    window: {
      setTitle: (title) => call("window:title", { title }),
      // Judged here first, by the parent's own judge: a refusal names its
      // cause before anything is posted (a function in params could not even
      // be posted).
      open: (req) => {
        let checked;
        try {
          checked = parseWindowOpen(req);
        } catch (err) {
          return Promise.reject(err);
        }
        return call("window:open", checked as unknown as Record<string, unknown>) as Promise<{ reused: boolean }>;
      },
      get key() {
        return launch?.key ?? null;
      },
      params: () => (launch ? copyParams(launch.params) : null),
      onParams,
    },
    surface: {
      // Judged here first, by the parent's own judge, as window.open is.
      open: (req) => {
        let checked;
        try {
          checked = parseSurfaceOpen(req);
        } catch (err) {
          return Promise.reject(err);
        }
        surfacesAsked = true;
        return call("surface:open", checked as unknown as Record<string, unknown>) as Promise<{ values: unknown; context: Record<string, unknown> }>;
      },
    },
    notify: (message, opts) => call("notify", { message, ...(opts ?? {}) }),
    services: {
      getConfig: (id) => call("services:config", { id }),
      status: (id) => call("services:status", { id }),
      call: (id, path, init) => call("services:call", { id, path, method: init?.method, body: init?.body }),
      connect,
    },
    storage: {
      get: (key) => call("storage:get", { key }) as Promise<string | null>,
      set: (key, value) => call("storage:set", { key, value }),
      remove: (key) => call("storage:remove", { key }),
      keys: () => call("storage:keys", {}) as Promise<string[]>,
    },
    assistant: {
      listAgents: () => call("assistant:list-agents", {}),
      startRun: (opts) =>
        call("assistant:start-run", {
          conversationId: opts.conversationId,
          agentId: opts.agentId,
          message: opts.message,
          editOfMessageId: opts.editOfMessageId,
          generation: opts.generation,
          instruction: opts.instruction,
          keepPartialOnStop: opts.keepPartialOnStop,
          speak: opts.speak,
          surfaceTools: opts.surfaceTools,
          attachments: opts.attachments,
        }),
      onRunEvent,
      postToolResult: (runId, callId, result) => call("assistant:tool-result", { runId, callId, result }),
      getActiveRun: (conversationId) => call("assistant:active-run", { conversationId }),
      cancelRun: (runId) => call("assistant:cancel-run", { runId }),
    },
    plugin: {
      call: (path, init) =>
        call("plugin:call", { path, ...(init ?? {}) }) as Promise<{ status: number; contentType: string; body: unknown }>,
      subscribe: subscribePluginEvents,
    },
    voice: {
      stop: () => call("voice:stop", {}),
      onState: onVoiceState,
      getOutput: () => (call("voice:get-output", {}) as Promise<{ voiceOutput: string }>).then((r) => r.voiceOutput),
      setOutput: (mode) => (call("voice:set-output", { voiceOutput: mode }) as Promise<{ voiceOutput: string }>).then((r) => r.voiceOutput),
      listVoices: (engine) => (call("voice:list-voices", engine ? { engine } : {}) as Promise<{ engines: unknown[] }>).then((r) => r.engines),
      getConversationVoice: (conversationId) => (call("voice:get-conversation-voice", { conversationId }) as Promise<{ voice: unknown }>).then((r) => r.voice),
      setConversationVoice: (conversationId, voice) =>
        (call("voice:set-conversation-voice", { conversationId, voice }) as Promise<{ voice: unknown }>).then((r) => r.voice),
      createVoice: async (opts) => {
        const { bytes, ...ref } = opts.audio;
        const audio = bytes === undefined ? ref : { ...ref, bytes: await recordingBytes(bytes) };
        const r = (await call("voice:create-voice", { engine: opts.engine, label: opts.label, transcript: opts.transcript, audio })) as { voice: unknown };
        return r.voice;
      },
      deleteVoice: (engine, id) => call("voice:delete-voice", { engine, id }),
      preview: (voice, text) => call("voice:preview", { voice, text }),
      speak: (opts) => call("voice:speak", { conversationId: opts.conversationId, messageId: opts.messageId }),
      getSettingsVoice: () => (call("voice:get-settings-voice", {}) as Promise<{ settings: unknown }>).then((r) => r.settings),
      record: (opts) =>
        call("voice:record", { maxSeconds: opts?.maxSeconds }) as Promise<{ audio: ArrayBuffer; mimeType: string; durationMs: number }>,
      stopRecording: () => call("voice:stop-recording", {}),
      transcribe: async (audio) => {
        const relayed = "bytes" in audio
          ? { bytes: await recordingBytes(audio.bytes), ...(audio.mimeType ? { mimeType: audio.mimeType } : (audio.bytes as Blob).type ? { mimeType: (audio.bytes as Blob).type } : {}) }
          : { path: audio.path };
        return (await call("voice:transcribe", { audio: relayed })) as { text: string };
      },
      currentParams: (params, specs) => currentParams(params, specs as VoiceParamSpec[]),
    },
  };

  // localStorage/sessionStorage shim (028). An opaque-origin app has no browser
  // storage, so back it with the per-app `storage` capability. localStorage is
  // hydrated SYNCHRONOUSLY from the snapshot the app-serving route inlined
  // (window.__bos_storage_snapshot) so a startup read never returns a cold null;
  // writes are write-through (best-effort — a no-op if `storage` isn't granted).
  // sessionStorage is in-memory only (ephemeral by spec). IndexedDB is not shimmed.
  const snapshot =
    (w as unknown as { __bos_storage_snapshot?: Record<string, string> }).__bos_storage_snapshot ?? {};

  const makeStorage = (
    backing: Map<string, string>,
    persist: { set: (k: string, v: string) => void; remove: (k: string) => void } | null,
  ): Storage =>
    ({
      getItem: (k: string): string | null => (backing.has(k) ? (backing.get(k) as string) : null),
      setItem: (k: string, v: string): void => {
        const val = String(v);
        backing.set(k, val);
        persist?.set(k, val);
      },
      removeItem: (k: string): void => {
        backing.delete(k);
        persist?.remove(k);
      },
      clear: (): void => {
        for (const k of Array.from(backing.keys())) persist?.remove(k);
        backing.clear();
      },
      key: (i: number): string | null => Array.from(backing.keys())[i] ?? null,
      get length(): number {
        return backing.size;
      },
    }) as unknown as Storage;

  // Only shim when native storage is UNAVAILABLE: an opaque-origin app's
  // localStorage throws a SecurityError on access. Same-origin apps keep their
  // real browser storage untouched — the shim must never silently move a
  // working app's data into BOS — so any OTHER error (storage full, …) means
  // native storage exists: it is reported, and the native one is kept.
  function nativeStorageWorks(): boolean {
    try {
      const probe = "__bos_probe__";
      window.localStorage.setItem(probe, "1");
      window.localStorage.removeItem(probe);
      return true;
    } catch (err) {
      if (err instanceof DOMException && err.name === "SecurityError") return false;
      console.error("[bos] localStorage probe failed — keeping the browser's own storage:", err);
      return true;
    }
  }

  if (!nativeStorageWorks()) {
    try {
      const local = new Map<string, string>(Object.entries(snapshot));
      Object.defineProperty(window, "localStorage", {
        configurable: true,
        value: makeStorage(local, {
          // Write-through is fire-and-forget (the Storage API is synchronous);
          // a failed write is logged to the app's console with its cause.
          set: (k, v) =>
            void (w.__bos as BosApi).storage.set(k, v).then(undefined, (err: unknown) => {
              console.error(`[bos] localStorage write-through failed (set ${k}):`, err);
            }),
          remove: (k) =>
            void (w.__bos as BosApi).storage.remove(k).then(undefined, (err: unknown) => {
              console.error(`[bos] localStorage write-through failed (remove ${k}):`, err);
            }),
        }),
      });
      Object.defineProperty(window, "sessionStorage", {
        configurable: true,
        value: makeStorage(new Map<string, string>(), null),
      });
    } catch (err) {
      // The browser refused the override: the app runs without the shim.
      console.error("[bos] could not install the localStorage shim:", err);
    }
  }

  window.dispatchEvent(new Event("bos:ready"));
})();
