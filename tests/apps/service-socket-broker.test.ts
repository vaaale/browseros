// The service socket broker — the parent-frame side of
// `window.__bos.services.connect(id)`.
//
// REPRODUCTION (2026-10-15, production, https://bos.schmopilot.com): the
// Terminal app, installed from a marketplace, runs in an iframe sandboxed
// WITHOUT allow-same-origin. Its shell socket was opened from INSIDE that
// frame:
//
//     ws = new WebSocket(`${wsScheme}//${location.host}${wsPath}`);
//
// An opaque-origin document's requests are cross-site, so Chrome does not
// attach the SameSite=Lax `bos_session` cookie to the handshake. Bastion
// refuses an unauthenticated upgrade (401 + Basic challenge) and Chrome
// reports only:
//
//     WebSocket connection to 'wss://…/__supervisor/services/terminal/ws'
//       failed: HTTP Authentication failed; no valid credentials available
//
// The same socket opened from the BOS page itself (same origin, cookie
// attached) connected and ran a shell command. So the socket has to be
// opened by the trusted parent frame and relayed over the postMessage broker —
// exactly as fs/settings/services:call already are. These tests pin that
// broker's own logic; the cross-frame, real-cookie path is covered by
// e2e/service-socket-broker.spec.ts.
//
//   npm run test:unit -- tests/apps/service-socket-broker.test.ts
import { test, expect } from "@playwright/test";
import {
  ServiceSocketBroker,
  isServiceSocketMethod,
  type ServiceSocketEnvelope,
  type ServiceSocketLike,
} from "../../src/components/apps/service-socket-broker";
import { serviceHttpBase, serviceSocketUrl, type PageLocation, type ServiceEndpointConfig } from "../../src/components/apps/service-endpoint";

// --------------------------------------------------------------- test harness

type Listener = (event: { data?: unknown; code?: number; reason?: string; wasClean?: boolean }) => void;

class FakeSocket implements ServiceSocketLike {
  binaryType: "blob" | "arraybuffer" = "blob";
  readyState = 0;
  sent: unknown[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  private listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {}

  addEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  send(data: unknown): void {
    if (this.readyState !== 1) throw new Error("InvalidStateError: still CONNECTING");
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    // A browser's rule, not a convenience: a script may close only with 1000
    // or 3000-4999. A fake that took any code let closeWindow's 1001 — which
    // throws in a real page — pass here (service-socket-close-codes.test.ts).
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
      throw new DOMException("invalid code", "InvalidAccessError");
    }
    this.closedWith = { code, reason };
    this.serverClose(code ?? 1005, reason ?? "");
  }

  // ---- driven by the test, playing the server
  serverOpen(): void {
    this.readyState = 1;
    this.emit("open", {});
  }
  serverMessage(data: unknown): void {
    this.emit("message", { data });
  }
  serverClose(code: number, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code, reason, wasClean: code === 1000 });
  }
  private emit(type: string, event: Parameters<Listener>[0]): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
}

const HTTPS_PAGE: PageLocation = {
  protocol: "https:",
  host: "bos.example.com",
  hostname: "bos.example.com",
  origin: "https://bos.example.com",
};

const SUPERVISED: ServiceEndpointConfig = {
  runtime: { port: 33243, host: "127.0.0.1" },
  wsPath: "/__supervisor/services/terminal/ws",
  httpPath: "/__supervisor/services/terminal/",
};

function harness(config: ServiceEndpointConfig = SUPERVISED, location: PageLocation = HTTPS_PAGE) {
  const sockets: FakeSocket[] = [];
  const configRequests: string[] = [];
  const broker = new ServiceSocketBroker({
    location: () => location,
    fetchConfig: async (id) => {
      configRequests.push(id);
      return config;
    },
    createSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
  });
  const pushed = new Map<string, ServiceSocketEnvelope[]>();
  const target = (windowId: string) => ({
    appId: "terminal",
    windowId,
    push: (m: ServiceSocketEnvelope) => pushed.set(windowId, [...(pushed.get(windowId) ?? []), m]),
  });
  return { broker, sockets, configRequests, pushed, target };
}

// --------------------------------------------------------------- endpoint

test.describe("service endpoint resolution", () => {
  test("a Supervisor-managed service is reached through the page's own host, with the page's scheme", () => {
    expect(serviceSocketUrl("terminal", SUPERVISED, HTTPS_PAGE)).toBe(
      "wss://bos.example.com/__supervisor/services/terminal/ws",
    );
    expect(serviceHttpBase("terminal", SUPERVISED, HTTPS_PAGE)).toBe(
      "https://bos.example.com/__supervisor/services/terminal/",
    );
  });

  test("without a Supervisor the service's own bound port is used directly", () => {
    const direct: ServiceEndpointConfig = { runtime: { port: 41000, host: "127.0.0.1" }, wsPath: null, httpPath: null };
    const page: PageLocation = { protocol: "http:", host: "localhost:3000", hostname: "localhost", origin: "http://localhost:3000" };
    expect(serviceSocketUrl("terminal", direct, page)).toBe("ws://localhost:41000");
    expect(serviceHttpBase("terminal", direct, page)).toBe("http://localhost:41000/");
  });

  test("a service with no bound port is an error that names the service, not a guessed URL", () => {
    const down: ServiceEndpointConfig = { runtime: null, wsPath: null, httpPath: null };
    expect(() => serviceSocketUrl("terminal", down, HTTPS_PAGE)).toThrow(/terminal.*no bound port/);
    expect(() => serviceHttpBase("terminal", down, HTTPS_PAGE)).toThrow(/terminal.*no bound port/);
  });
});

// --------------------------------------------------------------- broker

test.describe("service socket broker", () => {
  test("owns exactly the services:socket-* namespace", () => {
    expect(isServiceSocketMethod("services:socket-open")).toBe(true);
    expect(isServiceSocketMethod("services:socket-send")).toBe(true);
    expect(isServiceSocketMethod("services:socket-close")).toBe(true);
    expect(isServiceSocketMethod("services:call")).toBe(false);
    expect(isServiceSocketMethod("services:config")).toBe(false);
  });

  test("the PARENT opens the socket, at the service's resolved URL", async () => {
    const h = harness();
    await h.broker.handle("services:socket-open", { id: "terminal", socketId: "s1" }, h.target("w1"));
    expect(h.configRequests).toEqual(["terminal"]);
    expect(h.sockets.map((s) => s.url)).toEqual(["wss://bos.example.com/__supervisor/services/terminal/ws"]);
    // Binary frames must survive postMessage's structured clone as-is.
    expect(h.sockets[0].binaryType).toBe("arraybuffer");
  });

  test("relays open, messages and close to the window that opened it, in order", async () => {
    const h = harness();
    await h.broker.handle("services:socket-open", { id: "terminal", socketId: "s1" }, h.target("w1"));
    const sock = h.sockets[0];
    sock.serverOpen();
    sock.serverMessage("$ ");
    sock.serverMessage("hello\n");
    sock.serverClose(1000, "bye");
    expect(h.pushed.get("w1")).toEqual([
      { __bos_socket: true, socketId: "s1", type: "open" },
      { __bos_socket: true, socketId: "s1", type: "message", data: "$ " },
      { __bos_socket: true, socketId: "s1", type: "message", data: "hello\n" },
      { __bos_socket: true, socketId: "s1", type: "close", code: 1000, reason: "bye", wasClean: true },
    ]);
  });

  test("send reaches the service; after close the socket is gone", async () => {
    const h = harness();
    await h.broker.handle("services:socket-open", { id: "terminal", socketId: "s1" }, h.target("w1"));
    h.sockets[0].serverOpen();
    await h.broker.handle("services:socket-send", { socketId: "s1", data: "ls\n" }, h.target("w1"));
    expect(h.sockets[0].sent).toEqual(["ls\n"]);

    await h.broker.handle("services:socket-close", { socketId: "s1", code: 1000, reason: "done" }, h.target("w1"));
    expect(h.sockets[0].closedWith).toEqual({ code: 1000, reason: "done" });
    await expect(h.broker.handle("services:socket-send", { socketId: "s1", data: "x" }, h.target("w1"))).rejects.toThrow(
      /unknown socket/,
    );
  });

  test("sending before the socket is open is refused, as a WebSocket would", async () => {
    const h = harness();
    await h.broker.handle("services:socket-open", { id: "terminal", socketId: "s1" }, h.target("w1"));
    await expect(h.broker.handle("services:socket-send", { socketId: "s1", data: "x" }, h.target("w1"))).rejects.toThrow(
      /not open/,
    );
  });

  test("a socket is reachable only from the window that opened it", async () => {
    const h = harness();
    await h.broker.handle("services:socket-open", { id: "terminal", socketId: "s1" }, h.target("w1"));
    h.sockets[0].serverOpen();
    // Another window (another app, or a second window of this one) guessing the id.
    await expect(h.broker.handle("services:socket-send", { socketId: "s1", data: "rm -rf ~\n" }, h.target("w2"))).rejects.toThrow(
      /unknown socket/,
    );
    await expect(h.broker.handle("services:socket-close", { socketId: "s1" }, h.target("w2"))).rejects.toThrow(/unknown socket/);
    expect(h.sockets[0].sent).toEqual([]);
    expect(h.sockets[0].closedWith).toBeNull();
    // ...and its events never reach the other window.
    h.sockets[0].serverMessage("secret");
    expect(h.pushed.get("w2")).toBeUndefined();
  });

  test("two windows may use the same socketId without colliding", async () => {
    const h = harness();
    await h.broker.handle("services:socket-open", { id: "terminal", socketId: "s1" }, h.target("w1"));
    await h.broker.handle("services:socket-open", { id: "terminal", socketId: "s1" }, h.target("w2"));
    expect(h.sockets).toHaveLength(2);
    h.sockets[1].serverOpen();
    expect(h.pushed.get("w1")).toBeUndefined();
    expect(h.pushed.get("w2")).toEqual([{ __bos_socket: true, socketId: "s1", type: "open" }]);
  });

  test("re-opening a live socketId in the same window is refused rather than orphaning the first", async () => {
    const h = harness();
    await h.broker.handle("services:socket-open", { id: "terminal", socketId: "s1" }, h.target("w1"));
    await expect(h.broker.handle("services:socket-open", { id: "terminal", socketId: "s1" }, h.target("w1"))).rejects.toThrow(
      /already open/,
    );
    expect(h.sockets).toHaveLength(1);
  });

  test("closing a window closes its sockets — and only its sockets", async () => {
    const h = harness();
    await h.broker.handle("services:socket-open", { id: "terminal", socketId: "a" }, h.target("w1"));
    await h.broker.handle("services:socket-open", { id: "terminal", socketId: "b" }, h.target("w1"));
    await h.broker.handle("services:socket-open", { id: "terminal", socketId: "a" }, h.target("w2"));
    h.broker.closeWindow("w1");
    expect(h.sockets[0].closedWith).not.toBeNull();
    expect(h.sockets[1].closedWith).not.toBeNull();
    expect(h.sockets[2].closedWith).toBeNull();
  });

  test("a service that isn't running rejects the open with a reason the app can show", async () => {
    const h = harness({ runtime: null, wsPath: "/__supervisor/services/terminal/ws", httpPath: null });
    await expect(h.broker.handle("services:socket-open", { id: "terminal", socketId: "s1" }, h.target("w1"))).rejects.toThrow(
      /terminal.*no bound port/,
    );
    expect(h.sockets).toHaveLength(0);
  });

  test("an open without a service id or socketId is rejected", async () => {
    const h = harness();
    await expect(h.broker.handle("services:socket-open", { socketId: "s1" }, h.target("w1"))).rejects.toThrow(/id/);
    await expect(h.broker.handle("services:socket-open", { id: "terminal" }, h.target("w1"))).rejects.toThrow(/socketId/);
  });
});
