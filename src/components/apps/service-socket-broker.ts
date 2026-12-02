"use client";

// The service socket broker — the PARENT-FRAME side of
// `window.__bos.services.connect(id)`.
//
// Why this exists: a `marketplace`-origin app runs in an iframe sandboxed
// WITHOUT allow-same-origin, so its documents have an opaque origin and every
// request it makes is cross-site to BOS. For fetch() that already meant "use
// the broker" (docs/dev/design-heuristics.md § "Opaque-origin sandboxed apps
// can't fetch() BOS APIs directly"). A WebSocket is not blocked the same way —
// it connects — but the browser leaves the SameSite=Lax `bos_session` cookie
// off its handshake, so behind Bastion it arrives unauthenticated and is
// refused with a 401. Terminal hit exactly this in production.
//
// So the trusted, same-origin parent opens the socket (the browser attaches
// the user's cookie, as for any same-origin request) and relays it over the
// existing postMessage broker:
//
//   child → parent  services:socket-open  {id, socketId}
//                   services:socket-send  {socketId, data}
//                   services:socket-close {socketId, code?, reason?}
//   parent → child  { __bos_socket: true, socketId, type: "open" | "message" | "error" | "close", ... }
//
// The child picks the socketId, so it can listen before the open call
// returns and no event can arrive for an id it doesn't know yet.
//
// Isolation: a socket is keyed by the WINDOW that opened it, and the windowId
// comes from the parent (IframeApp), never from the child. Another app — or
// another window of the same app — addressing that socketId gets "unknown
// socket", and its events are pushed to the opening window only.

import { serviceSocketUrl, type PageLocation, type ServiceEndpointConfig } from "./service-endpoint";
import { ownServiceId } from "./own-service";

/** One parent→child socket event. */
export type ServiceSocketEnvelope =
  | { __bos_socket: true; socketId: string; type: "open" }
  | { __bos_socket: true; socketId: string; type: "message"; data: unknown }
  | { __bos_socket: true; socketId: string; type: "error" }
  | { __bos_socket: true; socketId: string; type: "close"; code: number; reason: string; wasClean: boolean };

/** How the broker reaches the child window that opened a socket. */
export interface ServiceSocketTarget {
  /** The app the frame belongs to — the PARENT's id, never the frame's. A
   *  socket may be opened only to this app's own item's service. */
  appId: string;
  windowId: string;
  push: (message: ServiceSocketEnvelope) => void;
}

/** The slice of the browser WebSocket the broker uses — the seam tests replace. */
export interface ServiceSocketLike {
  binaryType: "blob" | "arraybuffer";
  readyState: number;
  send(data: never): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "error" | "close", listener: (event: never) => void): void;
}

export interface ServiceSocketBrokerDeps {
  location: () => PageLocation;
  fetchConfig: (id: string) => Promise<ServiceEndpointConfig>;
  createSocket: (url: string) => ServiceSocketLike;
}

const OPEN = 1;

interface Entry {
  socket: ServiceSocketLike;
  windowId: string;
}

const key = (windowId: string, socketId: string) => `${windowId}\u0000${socketId}`;

export class ServiceSocketBroker {
  private readonly sockets = new Map<string, Entry>();

  constructor(private readonly deps: ServiceSocketBrokerDeps) {}

  /** Route one `services:socket-*` method. The caller (IframeApp) has already
   *  enforced the `services:read` capability gate. */
  async handle(method: string, params: Record<string, unknown>, target: ServiceSocketTarget): Promise<unknown> {
    switch (method) {
      case "services:socket-open":
        return this.open(params, target);
      case "services:socket-send":
        return this.send(params, target);
      case "services:socket-close":
        return this.close(params, target);
      default:
        throw new Error(`Unknown method: ${method}`);
    }
  }

  /** The window closed: its sockets go with it. Called from IframeApp's
   *  unmount cleanup, where a throw takes the BOS page down with it — so the
   *  code is one a script may send: 1000 or 3000-4999 (WHATWG WebSockets).
   *  1001 "going away" is the browser's own, and closing with it throws
   *  InvalidAccessError. */
  closeWindow(windowId: string): void {
    for (const [k, entry] of this.sockets) {
      if (entry.windowId !== windowId) continue;
      this.sockets.delete(k);
      entry.socket.close(1000, "window closed");
    }
  }

  private async open(params: Record<string, unknown>, target: ServiceSocketTarget): Promise<{ ok: true }> {
    const id = ownServiceId("services.connect", params, target.appId);
    const socketId = typeof params.socketId === "string" ? params.socketId : "";
    if (!socketId) throw new Error("services.connect: a socketId is required");
    const k = key(target.windowId, socketId);
    if (this.sockets.has(k)) throw new Error(`socket "${socketId}" is already open`);

    const config = await this.deps.fetchConfig(id);
    const url = serviceSocketUrl(id, config, this.deps.location());
    // Re-checked after the await: two opens of one id can interleave there.
    if (this.sockets.has(k)) throw new Error(`socket "${socketId}" is already open`);

    const socket = this.deps.createSocket(url);
    socket.binaryType = "arraybuffer";
    const entry: Entry = { socket, windowId: target.windowId };
    this.sockets.set(k, entry);

    // A socket that has been replaced or closed must not keep talking to the
    // window — only the live entry relays.
    const live = () => this.sockets.get(k) === entry;
    socket.addEventListener("open", () => {
      if (live()) target.push({ __bos_socket: true, socketId, type: "open" });
    });
    socket.addEventListener("message", (event: { data: unknown }) => {
      if (live()) target.push({ __bos_socket: true, socketId, type: "message", data: event.data });
    });
    socket.addEventListener("error", () => {
      if (live()) target.push({ __bos_socket: true, socketId, type: "error" });
    });
    socket.addEventListener("close", (event: { code: number; reason: string; wasClean: boolean }) => {
      if (!live()) return;
      this.sockets.delete(k);
      target.push({
        __bos_socket: true,
        socketId,
        type: "close",
        code: event.code,
        reason: event.reason,
        wasClean: event.wasClean,
      });
    });
    return { ok: true };
  }

  private send(params: Record<string, unknown>, target: ServiceSocketTarget): { ok: true } {
    const socketId = String(params.socketId ?? "");
    const entry = this.sockets.get(key(target.windowId, socketId));
    if (!entry) throw new Error(`unknown socket "${socketId}"`);
    if (entry.socket.readyState !== OPEN) throw new Error(`socket "${socketId}" is not open`);
    entry.socket.send(params.data as never);
    return { ok: true };
  }

  private close(params: Record<string, unknown>, target: ServiceSocketTarget): { ok: true } {
    const socketId = String(params.socketId ?? "");
    const entry = this.sockets.get(key(target.windowId, socketId));
    if (!entry) throw new Error(`unknown socket "${socketId}"`);
    const code = typeof params.code === "number" ? params.code : undefined;
    const reason = typeof params.reason === "string" ? params.reason : undefined;
    // The entry stays until the socket's own close event, which relays the
    // final code/reason to the child exactly as a direct WebSocket would.
    entry.socket.close(code, reason);
    return { ok: true };
  }
}

/** True for this broker's method namespace. */
export function isServiceSocketMethod(method: string): boolean {
  return method.startsWith("services:socket-");
}

let browserBroker: ServiceSocketBroker | null = null;

/** The page's one broker, wired to the real browser. Module-level so a socket
 *  outlives an IframeApp effect re-run (e.g. a capability toggle). */
export function serviceSocketBroker(): ServiceSocketBroker {
  browserBroker ??= new ServiceSocketBroker({
    location: () => window.location,
    fetchConfig: async (id) => {
      const res = await fetch(`/api/services/${encodeURIComponent(id)}/config`);
      if (!res.ok) throw new Error(`service "${id}": config lookup failed (HTTP ${res.status})`);
      return (await res.json()) as ServiceEndpointConfig;
    },
    createSocket: (url) => new WebSocket(url) as unknown as ServiceSocketLike,
  });
  return browserBroker;
}
