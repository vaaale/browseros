// The parent frame tails an item's plugin events ONCE per app and hands each
// window what lies past its own cursor — in order, never twice, told about
// gaps and restarts, and told why when the server refuses (spec 057 FR-020,
// AS7.2; design §3.10 `plugin:subscribe`, ADR-9, §8 row 28).
//
//   npm run test:unit -- tests/apps/plugin-subscribe.test.ts
//
// An opaque-origin app cannot open /api/plugin-events itself (no CORS), so the
// role-play Monitor had no way to hear its plugin at all. The broker holds the
// one NDJSON tail for the app, restarts it at a lower cursor when a window needs
// older events, reconnects from its cursor when the stream drops, and stops it
// when the last window goes. The server's ring is the only cache.

import { test, expect } from "@playwright/test";
import { PluginBroker, type PluginEventPush } from "../../src/components/apps/plugin-broker";

const ORIGIN = "http://bos.test";

/** One response the fake server is streaming. */
class Stream {
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  readonly response: Response;
  constructor(readonly url: URL, signal: AbortSignal | undefined) {
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (this.controller = c) });
    this.response = new Response(body, { headers: { "content-type": "application/x-ndjson" } });
    signal?.addEventListener("abort", () => this.controller.error(new DOMException("aborted", "AbortError")), { once: true });
    this.aborted = () => signal?.aborted ?? false;
  }
  aborted: () => boolean;
  send(...lines: object[]) {
    for (const line of lines) this.controller.enqueue(new TextEncoder().encode(`${JSON.stringify(line)}\n`));
  }
  end() {
    this.controller.close();
  }
}

/** A fake parent-frame fetch: each request to the events route opens a Stream,
 *  or answers what `refuse` returns. */
function server(refuse?: (url: URL) => Response | undefined) {
  const streams: Stream[] = [];
  const opened: Array<() => void> = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const refusal = refuse?.(url);
    if (refusal) return refusal;
    const stream = new Stream(url, init?.signal ?? undefined);
    streams.push(stream);
    opened.splice(0).forEach((fn) => fn());
    return stream.response;
  };
  /** Wait for the nth stream (0-based) to be opened. */
  const nth = async (n: number): Promise<Stream> => {
    while (streams.length <= n) await new Promise<void>((resolve) => opened.push(resolve));
    return streams[n];
  };
  const sleeps: number[] = [];
  const broker = new PluginBroker("role-play", { fetch, origin: ORIGIN, sleep: async (ms) => void sleeps.push(ms) });
  return { broker, streams, nth, sleeps };
}

function window(id: string) {
  const got: PluginEventPush[] = [];
  return { target: { windowId: id, push: (m: PluginEventPush) => void got.push(m) }, got };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

const subscribe = (broker: PluginBroker, w: ReturnType<typeof window>, params: Record<string, unknown> = {}) =>
  broker.handle("plugin:subscribe", params, w.target);

const event = (seq: number) => ({ type: "event", seq, event: { n: seq } });

test("a window hears the plugin's events in order, each with the epoch", async () => {
  const { broker, nth } = server();
  const w = window("w1");
  await subscribe(broker, w);
  const s = await nth(0);
  expect(s.url.pathname).toBe("/api/plugin-events/role-play");
  expect(s.url.searchParams.get("since")).toBe("0");

  s.send({ type: "hello", epoch: "E1", oldest: 1, latest: 2 }, event(1), { type: "ping" }, event(2));
  await settle();

  expect(w.got).toEqual([
    { __bos_plugin_event: true, kind: "event", seq: 1, event: { n: 1 }, epoch: "E1" },
    { __bos_plugin_event: true, kind: "event", seq: 2, event: { n: 2 }, epoch: "E1" },
  ]);
});

test("events the ring no longer holds reach the window as one gap, counted from its own cursor", async () => {
  const { broker, nth } = server();
  const w = window("w1");
  await subscribe(broker, w, { since: 2, epoch: "E1" });
  const s = await nth(0);
  expect(s.url.searchParams.get("since")).toBe("2");
  expect(s.url.searchParams.get("epoch")).toBe("E1");

  s.send({ type: "hello", epoch: "E1", oldest: 6, latest: 7 }, { type: "gap", missed: 3 }, event(6), event(7));
  await settle();

  expect(w.got.map((m) => [m.kind, m.seq ?? m.missed])).toEqual([
    ["gap", 3],
    ["event", 6],
    ["event", 7],
  ]);
});

test("a cursor from an earlier BOS process is reset, then the window hears the new epoch from its start", async () => {
  const { broker, nth } = server();
  const w = window("w1");
  await subscribe(broker, w, { since: 40, epoch: "OLD" });
  const s = await nth(0);

  s.send({ type: "hello", epoch: "NEW", oldest: 1, latest: 1 }, { type: "gap", missed: null }, event(1));
  await settle();

  expect(w.got).toEqual([
    { __bos_plugin_event: true, kind: "reset", epoch: "NEW" },
    { __bos_plugin_event: true, kind: "event", seq: 1, event: { n: 1 }, epoch: "NEW" },
  ]);
});

// The stream serves from the LOWEST cursor it was opened at. A window the hello
// resets to 0 needs what lies below that — a stream left where it was would
// never hand it the epoch's first events.
test("a window the hello resets reopens the stream from the start, and the other window hears nothing twice", async () => {
  const { broker, nth } = server();
  const a = window("a");
  const b = window("b");
  await subscribe(broker, a, { since: 2, epoch: "E1" });
  await subscribe(broker, b, { since: 2, epoch: "OLD" });
  const first = await nth(0);
  expect(first.url.searchParams.get("since")).toBe("2");

  first.send({ type: "hello", epoch: "E1", oldest: 1, latest: 3 }, event(3));
  const second = await nth(1);
  expect(second.url.searchParams.get("since")).toBe("0");
  second.send({ type: "hello", epoch: "E1", oldest: 1, latest: 3 }, event(1), event(2), event(3));
  await settle();

  expect(a.got.map((m) => m.seq)).toEqual([3]);
  expect(b.got.map((m) => m.kind + (m.seq ?? ""))).toEqual(["reset", "event1", "event2", "event3"]);
});

test("two windows share one tail; a window needing older events restarts it lower, and nobody hears an event twice", async () => {
  const { broker, nth, streams } = server();
  const a = window("a");
  await subscribe(broker, a);
  const first = await nth(0);
  first.send({ type: "hello", epoch: "E1", oldest: 1, latest: 3 }, event(1), event(2), event(3));
  await settle();

  const b = window("b");
  await subscribe(broker, b, { since: 3, epoch: "E1" });
  await settle();
  expect(streams).toHaveLength(1); // b is at the tail's position: no new stream
  first.send(event(4));
  await settle();
  expect(b.got.map((m) => m.seq)).toEqual([4]);

  const c = window("c");
  await subscribe(broker, c, { since: 1, epoch: "E1" });
  const second = await nth(1);
  expect(first.aborted()).toBe(true);
  expect(second.url.searchParams.get("since")).toBe("1");
  second.send({ type: "hello", epoch: "E1", oldest: 1, latest: 4 }, event(2), event(3), event(4), event(5));
  await settle();

  expect(a.got.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
  expect(b.got.map((m) => m.seq)).toEqual([4, 5]);
  expect(c.got.map((m) => m.seq)).toEqual([2, 3, 4, 5]);
});

test("a stream that drops is reopened from the cursor, after a backoff", async () => {
  const { broker, nth, sleeps } = server();
  const w = window("w1");
  await subscribe(broker, w);
  const first = await nth(0);
  first.send({ type: "hello", epoch: "E1", oldest: 1, latest: 2 }, event(1), event(2));
  await settle();
  first.end();

  const second = await nth(1);
  expect(sleeps).toHaveLength(1);
  expect(second.url.searchParams.get("since")).toBe("2");
  expect(second.url.searchParams.get("epoch")).toBe("E1");
  second.send({ type: "hello", epoch: "E1", oldest: 1, latest: 3 }, event(3));
  await settle();
  expect(w.got.map((m) => m.seq)).toEqual([1, 2, 3]);
});

test("a refusal reaches every window as an error with the server's reason, and is not retried", async () => {
  const { broker, streams, sleeps } = server(() => Response.json({ error: 'no plugin is loaded for item "role-play"' }, { status: 404 }));
  const a = window("a");
  const b = window("b");
  await subscribe(broker, a);
  await subscribe(broker, b);
  await settle();

  const error = { __bos_plugin_event: true, kind: "error", error: 'no plugin is loaded for item "role-play"' };
  expect(a.got).toEqual([error]);
  expect(b.got).toEqual([error]);
  expect(streams).toEqual([]);
  expect(sleeps).toEqual([]);
});

test("the tail stops when the last window unsubscribes or closes", async () => {
  const { broker, nth } = server();
  const a = window("a");
  const b = window("b");
  await subscribe(broker, a);
  await subscribe(broker, b);
  const s = await nth(0);

  await broker.handle("plugin:unsubscribe", {}, a.target);
  expect(s.aborted()).toBe(false);
  broker.detachWindow("b");
  expect(s.aborted()).toBe(true);
});

test("a subscribe naming another item, or with a cursor that is not a sequence number, is refused", async () => {
  const { broker, streams } = server();
  await expect(subscribe(broker, window("w"), { itemId: "knowledge-base" })).rejects.toThrow(/"role-play".*"knowledge-base"/);
  await expect(subscribe(broker, window("w"), { since: -1 })).rejects.toThrow(/since/);
  await expect(subscribe(broker, window("w"), { since: "7" })).rejects.toThrow(/since/);
  await settle();
  expect(streams).toEqual([]);
});
