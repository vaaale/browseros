// The BrowserOS iframe SDK (028). Runs INSIDE an installed/marketplace app's
// sandboxed iframe; bundled to /__bos/sdk.js by the route (esbuild, IIFE).
//
// It gives apps a promise-based API over the postMessage broker in
// IframeApp.tsx. Only capabilities granted in the app's manifest are honoured by
// the parent; ungranted calls reject. This module is the SINGLE channel an
// opaque-origin app has to BOS (028 sandbox), so it is deliberately small and
// dependency-free. NOT server-only — it is browser code.

interface BosResponse {
  __bos_response?: true;
  seq: number;
  result?: unknown;
  error?: string;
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
  message: string;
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
  fs: {
    list: (path: string) => Promise<unknown>;
    read: (path: string) => Promise<unknown>;
    write: (path: string, content: string) => Promise<unknown>;
    delete: (path: string) => Promise<unknown>;
  };
  settings: { get: () => Promise<unknown> };
  window: { setTitle: (title: string) => Promise<unknown> };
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
}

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
    if (d.error) p.reject(new Error(d.error));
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
    for (const cb of [...(runListeners.get(d.runId) ?? [])]) {
      try {
        cb(event);
      } catch {
        /* an app's handler throwing must not stop the other listeners */
      }
    }
  });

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
      void call("assistant:events-attach", { runId, since: runCursors.get(runId) ?? 0 }).catch(() => undefined);
    }
    return () => {
      const s = runListeners.get(runId);
      if (!s) return;
      s.delete(cb);
      if (s.size === 0) runListeners.delete(runId);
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
  window.addEventListener("pagehide", () => {
    for (const id of sockets.keys()) void call("services:socket-close", { socketId: id, code: 1001, reason: "page unloaded" });
  });

  let socketSeq = 0;

  function connect(id: string): BosSocket {
    const socketId = `s${++socketSeq}-${Math.random().toString(36).slice(2, 10)}`;
    const listeners = new Map<BosSocketEventType, Set<BosSocketListener>>();
    let readyState = 0;

    const emit = (type: BosSocketEventType, event: Parameters<BosSocketListener>[0]) => {
      const handler = sock[`on${type}` as "onopen"];
      for (const fn of [handler, ...(listeners.get(type) ?? [])]) {
        if (!fn) continue;
        try {
          fn(event);
        } catch (err) {
          // Same as a browser: a throwing handler is reported, not fatal to the others.
          console.error(err);
        }
      }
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

  w.__bos = {
    fs: {
      list: (path) => call("fs:list", { path }),
      read: (path) => call("fs:read", { path }),
      write: (path, content) => call("fs:write", { path, content }),
      delete: (path) => call("fs:delete", { path }),
    },
    settings: { get: () => call("settings:get", {}) },
    window: { setTitle: (title) => call("window:title", { title }) },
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
          surfaceTools: opts.surfaceTools,
          attachments: opts.attachments,
        }),
      onRunEvent,
      postToolResult: (runId, callId, result) => call("assistant:tool-result", { runId, callId, result }),
      getActiveRun: (conversationId) => call("assistant:active-run", { conversationId }),
      cancelRun: (runId) => call("assistant:cancel-run", { runId }),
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

  // Only shim when native storage is UNAVAILABLE (opaque-origin apps throw on
  // access). Same-origin apps keep their real browser storage untouched — the
  // shim must never silently move a working app's data into BOS.
  function nativeStorageWorks(): boolean {
    try {
      const probe = "__bos_probe__";
      window.localStorage.setItem(probe, "1");
      window.localStorage.removeItem(probe);
      return true;
    } catch {
      return false;
    }
  }

  if (!nativeStorageWorks()) {
    try {
      const local = new Map<string, string>(Object.entries(snapshot));
      Object.defineProperty(window, "localStorage", {
        configurable: true,
        value: makeStorage(local, {
          set: (k, v) => void (w.__bos as BosApi).storage.set(k, v).catch(() => {}),
          remove: (k) => void (w.__bos as BosApi).storage.remove(k).catch(() => {}),
        }),
      });
      Object.defineProperty(window, "sessionStorage", {
        configurable: true,
        value: makeStorage(new Map<string, string>(), null),
      });
    } catch {
      // Browser refused the override — nothing more we can do.
    }
  }

  window.dispatchEvent(new Event("bos:ready"));
})();
