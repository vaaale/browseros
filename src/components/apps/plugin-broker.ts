"use client";

// The plugin broker (057 FR-019, design §3.10) — the PARENT-FRAME side of the
// `plugin` app capability: an app talks to its OWN item's plugin.
//
// A marketplace app runs at an opaque origin and cannot fetch BOS (no CORS, by
// design — docs/dev/design-heuristics.md § "Opaque-origin sandboxed apps can't
// fetch() BOS APIs directly"). The trusted, same-origin parent frame performs
// the call and relays the result over the postMessage broker, as the assistant
// broker does for runs (assistant-broker.ts — the shape this follows).
//
//   plugin:call      → one request to /api/plugin/<appId>/<path>, JSON or bytes
//   plugin:subscribe → the plugin's events, pushed to the window (057 FR-020)
//
// The app id comes from the PARENT (IframeApp's `appId`), never from the frame,
// and every URL goes through confineUrl, judged on the resolved URL: the
// parent's request is same-origin, so a path that escaped
// `/api/plugin/<appId>/` would be BOS calling any of its own routes (M1).

import { confineUrl } from "./confine-url";
import { responseError } from "@/lib/http/response-error";
import { parseJsonOrUndefined } from "@/lib/safe-parse";

export interface PluginBrokerDeps {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  /** BOS's origin — the parent frame's. */
  origin: string;
  /** The wait before a dropped event stream is reopened. */
  sleep?: (ms: number) => Promise<void>;
}

/** What a subscribed window is pushed (057 design §3.10):
 *  - `event` — one of the plugin's events, past the window's cursor;
 *  - `gap` — `missed` events past its cursor that the ring no longer holds;
 *  - `reset` — its cursor came from an earlier BOS process: it starts over;
 *  - `error` — the server refused the stream, with its reason. The
 *    subscription is over; subscribing again tries afresh. */
export interface PluginEventPush {
  __bos_plugin_event: true;
  kind: "event" | "gap" | "reset" | "error";
  seq?: number;
  event?: unknown;
  missed?: number;
  epoch?: string;
  error?: string;
}

/** The window a push targets — resolved lazily by IframeApp, so an iframe
 *  reload (same element, new contentWindow) still receives them. */
export interface PluginBrokerTarget {
  windowId: string;
  push: (message: PluginEventPush) => void;
}

interface Subscriber {
  push: PluginBrokerTarget["push"];
  /** The highest seq this window has been handed, or accounted for by a gap. */
  cursor: number;
  /** The epoch its cursor belongs to; undefined when it came without one. */
  epoch?: string;
}

/** The one stream of the app's plugin events. Replaced, never reused: a tail
 *  that is no longer `this.tail` has been aborted and stops. */
interface Tail {
  abort: AbortController;
  /** The highest seq the stream has delivered — where a reconnect resumes. */
  since: number;
  /** The epoch the open connection asked with. A server whose ring has
   *  another epoch replays all of it, whatever `since` said. */
  asked?: string;
}

/** Reconnect waits: short after a stream that carried events (a proxy
 *  hiccup), doubling while it keeps failing, capped. */
const RETRY_AFTER_TRAFFIC_MS = 500;
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 30_000;

/** What `plugin:call` answers: the status, the content type, and the body —
 *  parsed JSON for `application/json`, else the bytes. */
export interface PluginCallResult {
  status: number;
  contentType: string;
  body: unknown;
}

/** Params that, when present, must name the app's own item. */
const ITEM_PARAMS = ["itemId", "pluginId", "appId"] as const;

function requestBody(params: Record<string, unknown>): { body?: BodyInit; contentType?: string } {
  const body = params.body;
  const declared = typeof params.contentType === "string" ? params.contentType : undefined;
  if (body === undefined) return {};
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    const view = body instanceof ArrayBuffer ? new Uint8Array(body) : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    // A copy over a plain ArrayBuffer: what fetch takes as a body.
    const bytes = new Uint8Array(view.byteLength);
    bytes.set(view);
    return { body: bytes, contentType: declared ?? "application/octet-stream" };
  }
  if (typeof body === "string") return { body, contentType: declared ?? "text/plain;charset=utf-8" };
  return { body: JSON.stringify(body), contentType: "application/json" };
}

export class PluginBroker {
  private readonly subscribers = new Map<string, Subscriber>();
  private tail: Tail | null = null;
  /** The epoch of the server's ring, from the tail's last hello. */
  private epoch: string | undefined;

  constructor(
    readonly appId: string,
    private readonly deps: PluginBrokerDeps,
  ) {}

  async handle(method: string, params: Record<string, unknown>, target?: PluginBrokerTarget): Promise<unknown> {
    switch (method) {
      case "plugin:call":
        return this.call(params);
      case "plugin:subscribe":
        return this.subscribe(params, requireTarget(method, target));
      case "plugin:unsubscribe":
        this.detachWindow(requireTarget(method, target).windowId);
        return { ok: true };
      default:
        throw new Error(`Unknown method: ${method}`);
    }
  }

  /** A window closed: it hears nothing more, and the tail stops with the last. */
  detachWindow(windowId: string): void {
    if (!this.subscribers.delete(windowId) || this.subscribers.size > 0) return;
    this.stopTail();
  }

  private assertOwnItem(params: Record<string, unknown>): void {
    for (const key of ITEM_PARAMS) {
      const named = params[key];
      if (named !== undefined && named !== this.appId) {
        throw new Error(`app "${this.appId}" may call only its own plugin, not "${String(named)}"`);
      }
    }
  }

  private subscribe(params: Record<string, unknown>, target: PluginBrokerTarget): { ok: true } {
    this.assertOwnItem(params);
    const since = params.since ?? 0;
    if (typeof since !== "number" || !Number.isSafeInteger(since) || since < 0) {
      throw new Error(`plugin:subscribe: since must be a sequence number (0 or more), not ${JSON.stringify(since)}`);
    }
    const epoch = typeof params.epoch === "string" ? params.epoch : undefined;
    // The same window subscribing again (an iframe reload) replaces itself.
    const sub: Subscriber = { push: target.push, cursor: since, epoch };
    this.subscribers.set(target.windowId, sub);
    // A running tail has already said hello: this window's cursor is judged
    // against it now, as the hello would have.
    if (this.tail && this.epoch !== undefined) this.reconcile(sub, this.epoch);
    if (!this.tail || sub.cursor < this.tail.since) this.restartTail();
    return { ok: true };
  }

  private async call(params: Record<string, unknown>): Promise<PluginCallResult> {
    this.assertOwnItem(params);
    const query =
      params.query && typeof params.query === "object"
        ? Object.fromEntries(Object.entries(params.query as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
        : undefined;
    const url = confineUrl(`${this.deps.origin}/api/plugin/${encodeURIComponent(this.appId)}/`, String(params.path ?? ""), query);
    const method = typeof params.method === "string" ? params.method.toUpperCase() : "GET";
    const { body, contentType } = requestBody(params);
    const res = await this.deps.fetch(url.toString(), {
      method,
      ...(contentType ? { headers: { "Content-Type": contentType } } : {}),
      ...(body !== undefined ? { body } : {}),
    });
    if (!res.ok) {
      // The plugin's own words — and, for a 404, the name that tells an app
      // "that is gone" from a failure (the SDK carries `name` across as
      // `errorName`): a window re-reading a record another deleted must not
      // have to read the message to know.
      const err = new Error(await responseError(res));
      if (res.status === 404) err.name = "NotFoundError";
      throw err;
    }
    const type = res.headers.get("content-type") ?? "";
    return { status: res.status, contentType: type, body: type.includes("application/json") ? await res.json() : await res.arrayBuffer() };
  }

  // ----------------------------------------------------------- the event tail

  private stopTail(): void {
    this.tail?.abort.abort();
    this.tail = null;
  }

  /** (Re)open the stream at the lowest cursor any window needs. Every window
   *  is handed only what lies past its own cursor, so nobody hears an event
   *  twice. */
  private restartTail(): void {
    this.stopTail();
    if (this.subscribers.size === 0) return;
    const tail: Tail = { abort: new AbortController(), since: this.lowestCursor() };
    this.tail = tail;
    void this.runTail(tail);
  }

  /** Never rejects: a drop is reconnected from the cursor, a refusal ends the
   *  subscription with the server's reason, and an aborted tail just stops. */
  private async runTail(tail: Tail): Promise<void> {
    let wait = RETRY_FIRST_MS;
    while (this.tail === tail) {
      let sawEvents = false;
      try {
        // Before the first hello, the epoch is the one the lowest cursor came with.
        tail.asked = this.epoch ?? [...this.subscribers.values()].find((s) => s.cursor === tail.since && s.epoch !== undefined)?.epoch;
        const query = new URLSearchParams({ since: String(tail.since), ...(tail.asked !== undefined ? { epoch: tail.asked } : {}) });
        const res = await this.deps.fetch(`${this.deps.origin}/api/plugin-events/${encodeURIComponent(this.appId)}?${query}`, { signal: tail.abort.signal });
        if (this.tail !== tail) return;
        if (res.status >= 400 && res.status < 500) {
          // 403, 404 (no plugin loaded — or the item was uninstalled), 400:
          // asking again gets the same answer.
          this.refused(tail, await responseError(res));
          return;
        }
        if (!res.ok || !res.body) throw new Error(`plugin events: HTTP ${res.status}: ${await responseError(res)}`);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffered = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (this.tail !== tail) return;
          if (done) break;
          buffered += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = buffered.indexOf("\n")) >= 0) {
            const text = buffered.slice(0, nl).trim();
            buffered = buffered.slice(nl + 1);
            if (!text) continue;
            const line = parseJsonOrUndefined(text) as StreamLine | undefined;
            if (!line || typeof line.type !== "string") {
              // The server's own protocol, broken: reconnecting would read it again.
              this.refused(tail, `plugin events: the server sent a line that is not a stream event: ${text.slice(0, 200)}`);
              return;
            }
            if (line.type === "event") sawEvents = true;
            this.deliver(tail, line);
            if (this.tail !== tail) return;
          }
        }
      } catch (err) {
        // Ours: the tail was replaced or stopped, and its fetch aborted.
        if (this.tail !== tail) return;
        // A dropped connection (BOS restarting, a proxy) — reopened below from
        // the cursor; the hello then says what, if anything, was missed.
        console.warn(`plugin events for "${this.appId}": the stream dropped; reconnecting`, err);
      }
      if (this.tail !== tail) return;
      const ms = sawEvents ? RETRY_AFTER_TRAFFIC_MS : wait;
      wait = sawEvents ? RETRY_FIRST_MS : Math.min(wait * 2, RETRY_MAX_MS);
      await (this.deps.sleep ?? sleep)(ms);
    }
  }

  private deliver(tail: Tail, line: StreamLine): void {
    switch (line.type) {
      case "hello": {
        const replaysAll = tail.asked !== undefined && tail.asked !== line.epoch;
        this.epoch = line.epoch;
        for (const sub of this.subscribers.values()) this.reconcile(sub, line.epoch, line.oldest);
        // A window reset below where this stream serves from needs what lies
        // under it — unless the server is replaying its whole ring anyway.
        if (!replaysAll && this.lowestCursor() < tail.since) this.restartTail();
        return;
      }
      case "event": {
        tail.since = Math.max(tail.since, line.seq);
        for (const sub of this.subscribers.values()) {
          if (line.seq <= sub.cursor) continue;
          sub.cursor = line.seq;
          sub.push({ __bos_plugin_event: true, kind: "event", seq: line.seq, event: line.event, epoch: this.epoch });
        }
        return;
      }
      // The stream's own gap is counted from the TAIL's cursor; each window's
      // is counted from its own, at the hello. Pings only keep proxies open.
      default:
        return;
    }
  }

  private lowestCursor(): number {
    return Math.min(...[...this.subscribers.values()].map((s) => s.cursor));
  }

  /** Judge a window's cursor against the ring: from another epoch, it starts
   *  over (`reset`); behind the oldest event still held, it is told how many
   *  it missed (`gap`). */
  private reconcile(sub: Subscriber, epoch: string, oldest?: number): void {
    if (sub.epoch !== undefined && sub.epoch !== epoch) {
      sub.cursor = 0;
      sub.push({ __bos_plugin_event: true, kind: "reset", epoch });
    }
    sub.epoch = epoch;
    if (oldest !== undefined && oldest - 1 > sub.cursor) {
      sub.push({ __bos_plugin_event: true, kind: "gap", missed: oldest - 1 - sub.cursor, epoch });
      sub.cursor = oldest - 1;
    }
  }

  private refused(tail: Tail, error: string): void {
    if (this.tail !== tail) return;
    this.tail = null;
    const subscribers = [...this.subscribers.values()];
    this.subscribers.clear();
    for (const sub of subscribers) sub.push({ __bos_plugin_event: true, kind: "error", error });
  }
}

type StreamLine =
  | { type: "hello"; epoch: string; oldest: number; latest: number }
  | { type: "event"; seq: number; event: unknown }
  | { type: "gap" | "ping" };

function requireTarget(method: string, target: PluginBrokerTarget | undefined): PluginBrokerTarget {
  if (!target) throw new Error(`${method} needs the window it pushes to`);
  return target;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One broker per app, shared by its windows (an iframe reload, a re-run
 *  effect and a second window keep it). */
const brokers = new Map<string, PluginBroker>();

export function getPluginBroker(appId: string): PluginBroker {
  let broker = brokers.get(appId);
  if (!broker) {
    broker = new PluginBroker(appId, { fetch: (input, init) => fetch(input, init), origin: window.location.origin });
    brokers.set(appId, broker);
  }
  return broker;
}

/** True for the broker's own method namespace. */
export function isPluginBrokerMethod(method: string): boolean {
  return method.startsWith("plugin:");
}
