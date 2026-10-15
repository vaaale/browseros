import { test, expect } from "@playwright/test";
import {
  MCP_APPS_PROTOCOL_VERSION,
  MAX_FRAME_HEIGHT,
  MIN_FRAME_HEIGHT,
  containerDimensionsFor,
  frameHeight,
  toolCallError,
  toolCallResponse,
  hostContextChangedNotification,
  handleAppMessage,
  toolResultFromPayload,
  toolResultNotification,
} from "../../src/lib/mcp/app-host";

// The host half of the MCP Apps postMessage handshake (SEP-1865).
//
// REPRODUCTION, before the fix: the tool-call card framed the document and
// stopped there —
//
//     <iframe srcDoc={ui.html} sandbox="allow-scripts allow-forms allow-popups" />
//
// — with no `message` listener at all. An MCP app's first act on mount is to
// post a `ui/initialize` REQUEST to window.parent and await its response before
// rendering anything (App.connect in @modelcontextprotocol/ext-apps). With no
// host answering, that promise never settles and every compliant app renders its
// "Connecting to MCP host…" placeholder forever. Framing the HTML is necessary
// and not sufficient.
//
// The reducer is kept pure and separate from the component precisely so this
// contract can be tested without a DOM: the component owns postMessage plumbing,
// this owns the protocol.
//
//     npm run test:unit -- tests/mcp/app-host-bridge.test.ts

const CTX = { toolResult: { content: [{ type: "text", text: "rows" }] } };

function initRequest(id: number | string = 1) {
  return {
    jsonrpc: "2.0",
    id,
    method: "ui/initialize",
    params: {
      appInfo: { name: "Demo App", version: "1.0.0" },
      appCapabilities: {},
      protocolVersion: MCP_APPS_PROTOCOL_VERSION,
    },
  };
}

test.describe("MCP Apps host bridge", () => {
  test("ui/initialize is answered with every field the app's schema requires", () => {
    const { post } = handleAppMessage(initRequest(7), CTX);
    expect(post).toHaveLength(1);

    const reply = post[0] as { id: unknown; result: Record<string, unknown> };
    expect(reply.id).toBe(7);
    // App.connect parses this against a zod object in which all four keys are
    // REQUIRED (only their inner fields are optional). Omitting any one makes
    // the app throw and render "Connection Error" — which looks to a user
    // exactly like a broken server.
    expect(Object.keys(reply.result).sort()).toEqual([
      "hostCapabilities",
      "hostContext",
      "hostInfo",
      "protocolVersion",
    ]);
    expect(reply.result.hostInfo).toMatchObject({ name: expect.any(String), version: expect.any(String) });
  });

  test("the app's requested protocol version is echoed back", () => {
    const req = { ...initRequest(), params: { ...initRequest().params, protocolVersion: "2026-01-26" } };
    const { post } = handleAppMessage(req, CTX);
    expect((post[0] as { result: { protocolVersion: string } }).result.protocolVersion).toBe("2026-01-26");
  });

  test("serverTools IS advertised, because the host now proxies tool calls", () => {
    // A capability is advertised only when it can be honoured: a compliant app
    // reads this object and gates its own controls on it, so claiming one the
    // host cannot serve makes the app fire a call that never answers. BOS
    // proxies `tools/call` back to the app's own server (see the proxy tests
    // below), so this is now true rather than aspirational.
    const caps = (handleAppMessage(initRequest(), CTX).post[0] as { result: { hostCapabilities: Record<string, unknown> } })
      .result.hostCapabilities;
    expect(caps.serverTools).toEqual({});
  });

  test("the tool result is delivered once the app reports initialized", () => {
    const { post } = handleAppMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, CTX);
    expect(post).toHaveLength(1);
    expect(post[0]).toEqual(toolResultNotification(CTX.toolResult));
    expect((post[0] as { params: unknown }).params).toEqual(CTX.toolResult);
  });

  test("an unknown REQUEST gets an error response rather than silence", () => {
    // A request the host drops leaves the app awaiting a promise that never
    // settles — the same dead end as no listener at all.
    const { post } = handleAppMessage({ jsonrpc: "2.0", id: 9, method: "ui/request-display-mode", params: {} }, CTX);
    expect(post).toHaveLength(1);
    expect(post[0]).toMatchObject({ id: 9, error: { code: -32601 } });
  });

  test("an unknown NOTIFICATION is ignored, not answered", () => {
    // Replying to a notification (no id) is a protocol violation.
    expect(handleAppMessage({ jsonrpc: "2.0", method: "ui/notifications/nonsense" }, CTX).post).toEqual([]);
  });

  test("size-changed asks the host to resize, and sends nothing back", () => {
    const r = handleAppMessage(
      { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { width: 800, height: 640 } },
      CTX,
    );
    expect(r.resize).toEqual({ width: 800, height: 640 });
    expect(r.post).toEqual([]);
  });

  test("non-JSON-RPC traffic on the window is ignored", () => {
    // The frame shares `window` with every other postMessage sender on the page
    // (Next.js dev HMR, extensions). Anything not shaped like JSON-RPC 2.0 must
    // produce neither a reply nor a throw.
    for (const junk of [null, undefined, "hello", 42, {}, { type: "webpackOk" }, { jsonrpc: "1.0", method: "x" }]) {
      const r = handleAppMessage(junk, CTX);
      expect(r.post, `junk: ${JSON.stringify(junk)}`).toEqual([]);
      expect(r.resize).toBeUndefined();
    }
  });

  test("with no tool result yet, initialized delivers nothing", () => {
    expect(handleAppMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" }, {}).post).toEqual([]);
  });
});

test.describe("an app can call its own server's tools through the host", () => {
  // MCP Apps lets a framed app call tools, but it cannot do so itself: the
  // frame is sandboxed WITHOUT allow-same-origin, so its origin is opaque and
  // `fetch("/api/…")` from inside it is blocked (see design-heuristics,
  // "Opaque-origin sandboxed apps can't fetch BOS APIs directly"). The app
  // therefore posts a `tools/call` REQUEST to the host and the host — which is
  // same-origin — performs it.
  //
  // The reducer cannot do I/O, so it hands the transport a `call` to run and
  // says nothing on the wire yet; the answer comes back through
  // toolCallResponse/toolCallError once the fetch settles.

  test("a tools/call request is handed to the transport, not answered inline", () => {
    const r = handleAppMessage(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get-police-incidents", arguments: { category: "Brann" } } },
      CTX,
    );
    expect(r.call).toEqual({ id: 4, name: "get-police-incidents", arguments: { category: "Brann" } });
    // Nothing posted yet — posting a placeholder would settle the app's promise
    // with a non-answer.
    expect(r.post).toEqual([]);
  });

  test("missing arguments become an empty object, not undefined", () => {
    const r = handleAppMessage({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "t" } }, CTX);
    expect(r.call).toEqual({ id: 5, name: "t", arguments: {} });
  });

  test("a tools/call with no tool name is rejected, not forwarded", () => {
    const r = handleAppMessage({ jsonrpc: "2.0", id: 6, method: "tools/call", params: {} }, CTX);
    expect(r.call).toBeUndefined();
    expect(r.post[0]).toMatchObject({ id: 6, error: { code: -32602 } });
  });

  test("a tools/call NOTIFICATION is ignored — there is nobody to answer", () => {
    const r = handleAppMessage({ jsonrpc: "2.0", method: "tools/call", params: { name: "t" } }, CTX);
    expect(r.call).toBeUndefined();
    expect(r.post).toEqual([]);
  });

  test("the result goes back as a JSON-RPC response carrying the raw CallToolResult", () => {
    const result = { content: [{ type: "text", text: "ok" }], structuredContent: { count: 2 } };
    expect(toolCallResponse(4, result)).toEqual({ jsonrpc: "2.0", id: 4, result });
  });

  test("a failed proxy call is a JSON-RPC error, so the app's promise REJECTS", () => {
    // Returning `{result: {isError: true}}` would make a transport failure look
    // like a tool that ran and failed. The app distinguishes the two.
    expect(toolCallError(4, "No MCP server available to this agent.")).toEqual({
      jsonrpc: "2.0",
      id: 4,
      error: { code: -32603, message: "No MCP server available to this agent." },
    });
  });
});

test.describe("the app is told how much room it has", () => {
  // The converse of size-changed. An app lays itself out against
  // `hostContext.containerDimensions` — one column or three, a table or cards —
  // and without it it is guessing. The host sends it at `ui/initialize` and
  // again, as `ui/notifications/host-context-changed`, whenever the frame's
  // width changes (window resize, chat pane resize).

  test("containerDimensions reaches the app in the initialize result", () => {
    const dims = containerDimensionsFor(820);
    const { post } = handleAppMessage(initRequest(), { ...CTX, containerDimensions: dims });
    const ctxOut = (post[0] as { result: { hostContext: Record<string, unknown> } }).result.hostContext;
    expect(ctxOut.containerDimensions).toEqual(dims);
  });

  test("width is concrete; height is a MAXIMUM, never a fixed value", () => {
    // The app chooses its own height and reports it back via size-changed, so
    // pinning `height` here would contradict that and make the app lay out to a
    // box it is about to resize. The ext-apps schema is explicit: specify
    // either width or maxWidth, and either height or maxHeight.
    const dims = containerDimensionsFor(820.4);
    expect(dims).toEqual({ width: 820, maxHeight: MAX_FRAME_HEIGHT });
    expect(dims).not.toHaveProperty("height");
  });

  test("a nonsense width is not forwarded as one", () => {
    expect(containerDimensionsFor(0).width).toBeUndefined();
    expect(containerDimensionsFor(Number.NaN).width).toBeUndefined();
    expect(containerDimensionsFor(-5).width).toBeUndefined();
  });

  test("a later change is a NOTIFICATION — no id, or the app would try to answer it", () => {
    const n = hostContextChangedNotification({ containerDimensions: containerDimensionsFor(600) });
    expect(n).toEqual({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: { containerDimensions: { width: 600, maxHeight: MAX_FRAME_HEIGHT } },
    });
    expect(n).not.toHaveProperty("id");
  });

  test("the host learns when the app is ready, so it does not push context too early", () => {
    // Anything sent before `ui/notifications/initialized` races the handshake:
    // the app's notification handlers are not attached until connect() resolves.
    expect(handleAppMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" }, CTX).ready).toBe(true);
    expect(handleAppMessage(initRequest(), CTX).ready).toBeUndefined();
  });
});

test.describe("the frame takes the height the app asks for", () => {
  // An MCP app measures its own content and reports it with
  // `ui/notifications/size-changed` (App.setupSizeChangedNotifications runs a
  // ResizeObserver, so it re-reports as content changes — filtering a list,
  // expanding a row). The host's job is to BE that height.
  //
  // REPRODUCTION, before the fix: the frame clamped to `MAX_HEIGHT = 720`. The
  // reference dashboard measures 1641px, so it was letterboxed into 720 and the
  // rest was reachable only by scrolling inside the iframe — the app looked cut
  // off, and shrinking it (filtering to one category) left the frame oversized.
  //
  //     npm run test:unit -- tests/mcp/app-host-bridge.test.ts

  test("a tall app gets the height it measured, not a fixed cap", () => {
    expect(frameHeight(1641)).toBe(1641);
  });

  test("a short app is allowed to be short", () => {
    expect(frameHeight(140)).toBe(140);
  });

  test("fractional heights round up, so content is never one pixel short", () => {
    expect(frameHeight(420.2)).toBe(421);
  });

  test("a zero or missing measurement keeps a usable frame", () => {
    // Apps report 0 transiently while laying out; collapsing the frame to
    // nothing makes it flicker away mid-render.
    expect(frameHeight(0)).toBe(MIN_FRAME_HEIGHT);
    expect(frameHeight(-10)).toBe(MIN_FRAME_HEIGHT);
    expect(frameHeight(Number.NaN)).toBe(MIN_FRAME_HEIGHT);
  });

  test("a pathological height is bounded — a frame is not a denial of service", () => {
    // The document is third-party. Honouring 10_000_000px would make the
    // conversation unusable; the app scrolls internally past the bound.
    expect(frameHeight(10_000_000)).toBe(MAX_FRAME_HEIGHT);
    expect(MAX_FRAME_HEIGHT).toBeGreaterThan(1641);
  });
});

test.describe("rebuilding the CallToolResult the app expects", () => {
  test("both the summary text and the structured data survive the round trip", () => {
    // The app reads `structuredContent`; the model read the text. The payload
    // carries both because the tool result is a single string channel, and the
    // app is handed the same CallToolResult shape its server produced.
    const result = toolResultFromPayload({
      text: "2 rows on the board.",
      structured: { rows: [{ id: "1" }], count: 1 },
    });
    expect(result).toEqual({
      content: [{ type: "text", text: "2 rows on the board." }],
      structuredContent: { rows: [{ id: "1" }], count: 1 },
    });
  });

  test("a text-only tool still yields a valid result", () => {
    expect(toolResultFromPayload({ text: "just prose" })).toEqual({
      content: [{ type: "text", text: "just prose" }],
    });
  });

  test("a payload with neither yields nothing to deliver", () => {
    expect(toolResultFromPayload({})).toBeUndefined();
  });
});
