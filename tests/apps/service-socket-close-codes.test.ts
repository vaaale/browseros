// Closing an app window that holds a service socket crashed the BOS page.
//
// REPRODUCTION (2026-11-05, local BOS behind the Supervisor): open the
// Terminal app, close its window. The page logged
//
//   window.onerror  InvalidAccessError: A parameter or an operation is not
//                   supported by the underlying object
//     at closeWindow (service-socket-broker.ts)
//
// IframeApp's unmount cleanup calls serviceSocketBroker().closeWindow(), which
// did `entry.socket.close(1001, "window closed")`. A script may close a
// WebSocket only with 1000 or 3000-4999 (WHATWG WebSockets, close()); 1001
// "going away" is the browser's own code, and passing it throws — here inside
// React's commit phase. The SDK made the same call on `pagehide`
// (`services:socket-close` with code 1001), and its socket handle passed ANY
// code through instead of refusing it the way the WebSocket it imitates does.
//
// The broker's unit tests never caught this: their fake socket accepted every
// code. These tests use Node's own WebSocket — the same WHATWG implementation
// contract a browser has, and it throws the same InvalidAccessError — against
// a real local server.
//
//   npm run test:unit -- tests/apps/service-socket-close-codes.test.ts
import { test, expect } from "@playwright/test";
import { WebSocketServer } from "ws";
import { ServiceSocketBroker, type ServiceSocketLike } from "../../src/components/apps/service-socket-broker";
import type { PageLocation } from "../../src/components/apps/service-endpoint";
import { appFrame, sdkSource, settle } from "./_sdk-frame";

const PAGE: PageLocation = { protocol: "http:", host: "localhost:8090", hostname: "127.0.0.1", origin: "http://localhost:8090" };

/** A real service socket server, recording how each connection was closed. */
async function service() {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const closes: Array<{ code: number; reason: string }> = [];
  let closed: () => void = () => {};
  const allClosed = (n: number) =>
    new Promise<void>((resolve) => {
      closed = () => {
        if (closes.length >= n) resolve();
      };
      closed();
    });
  server.on("connection", (ws) => {
    ws.on("close", (code, reason) => {
      closes.push({ code, reason: reason.toString() });
      closed();
    });
  });
  const port = (server.address() as { port: number }).port;
  // ws v8's close() waits for open connections instead of ending them.
  const stop = () => {
    for (const client of server.clients) client.terminate();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { port, closes, allClosed, stop };
}

/** The broker as the BOS page builds it, with a real WebSocket. */
function realBroker(port: number) {
  const opened: Array<Promise<void>> = [];
  const broker = new ServiceSocketBroker({
    location: () => PAGE,
    fetchConfig: async () => ({ runtime: { port, host: "127.0.0.1" }, wsPath: null, httpPath: null }),
    createSocket: (url) => {
      const ws = new WebSocket(url);
      opened.push(new Promise<void>((resolve) => ws.addEventListener("open", () => resolve())));
      return ws as unknown as ServiceSocketLike;
    },
  });
  const target = (windowId: string) => ({ appId: "terminal", windowId, push: () => {} });
  return { broker, target, allOpen: () => Promise.all(opened) };
}

test("closing an app window closes its service sockets without throwing", async () => {
  const svc = await service();
  try {
    const { broker, target, allOpen } = realBroker(svc.port);
    await broker.handle("services:socket-open", { id: "terminal", socketId: "a" }, target("w1"));
    await broker.handle("services:socket-open", { id: "terminal", socketId: "b" }, target("w1"));
    await allOpen();

    expect(() => broker.closeWindow("w1")).not.toThrow();

    await svc.allClosed(2);
    expect(svc.closes).toEqual([
      { code: 1000, reason: "window closed" },
      { code: 1000, reason: "window closed" },
    ]);
  } finally {
    await svc.stop();
  }
});

type SdkSocket = { readyState: number; close(code?: number, reason?: string): void };
type Bos = { services: { connect(id: string): SdkSocket } };

test("a frame unloading closes its sockets with a close the parent's socket accepts", async () => {
  const svc = await service();
  try {
    const { broker, target, allOpen } = realBroker(svc.port);
    const frame = appFrame<Bos>(await sdkSource());
    frame.bos.services.connect("terminal");
    const open = frame.posted.find((m) => m.method === "services:socket-open")!;
    await broker.handle("services:socket-open", open.params, target("w1"));
    await allOpen();

    frame.fire("pagehide");
    await settle();

    // What the frame asked for goes to the real broker, as IframeApp relays it.
    const close = frame.posted.find((m) => m.method === "services:socket-close")!;
    await expect(broker.handle("services:socket-close", close.params, target("w1"))).resolves.toEqual({ ok: true });
    await svc.allClosed(1);
    expect(svc.closes).toEqual([{ code: 1000, reason: "page unloaded" }]);
  } finally {
    await svc.stop();
  }
});

test("the SDK socket refuses a close a WebSocket refuses, the same way, and stays open", async () => {
  const frame = appFrame<Bos>(await sdkSource());
  const sock = frame.bos.services.connect("terminal");
  frame.reply("services:socket-open", { result: { ok: true } });
  frame.deliver({ __bos_socket: true, socketId: frame.posted[0].params.socketId, type: "open" });
  await settle();
  expect(sock.readyState).toBe(1);

  const asWebSocket = (code?: number, reason?: string) => {
    // The contract the handle imitates: Node's WHATWG WebSocket, never connected.
    const ws = new WebSocket("ws://127.0.0.1:9");
    ws.addEventListener("error", () => {});
    try {
      ws.close(code, reason);
      return "ok";
    } catch (err) {
      return (err as DOMException).name;
    }
  };
  for (const [code, reason] of [[1001, ""], [2999, ""], [5000, ""], [1000, "x".repeat(124)]] as const) {
    const expected = asWebSocket(code, reason);
    expect(expected, `a WebSocket refuses close(${code})`).not.toBe("ok");
    expect(() => sock.close(code, reason)).toThrow(expect.objectContaining({ name: expected }));
  }

  expect(sock.readyState, "a refused close leaves the socket open").toBe(1);
  expect(frame.posted.filter((m) => m.method === "services:socket-close")).toEqual([]);
});
