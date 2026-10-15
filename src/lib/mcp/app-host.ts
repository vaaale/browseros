// The HOST half of the MCP Apps postMessage protocol (SEP-1865).
//
// An MCP app is an HTML document the host frames. On mount it opens a JSON-RPC
// channel to `window.parent` and sends a `ui/initialize` REQUEST, and it renders
// nothing until that request is answered. Framing the document without answering
// leaves every compliant app stuck on its "connecting" placeholder — so this
// file is not an enhancement of the iframe, it is what makes the iframe work.
//
// Deliberately pure and framework-free: no DOM, no React, no Node. The chat card
// owns the transport (which window to listen to, where to post), this owns the
// protocol. Keeping the two apart is what lets the protocol be tested without a
// browser — and the protocol is the part with the sharp edges.

/** The MCP Apps protocol revision BOS implements — matches the constant in
 *  @modelcontextprotocol/ext-apps. */
export const MCP_APPS_PROTOCOL_VERSION = "2026-01-26";

const HOST_INFO = { name: "BrowserOS", version: "0.1.0" } as const;

/** What BOS can do for a framed app.
 *
 *  Advertise only what can be honoured: a well-built app reads this object and
 *  gates its own controls on it, so a capability claimed but not served makes
 *  the app fire a call that never answers.
 *
 *  `serverTools` — the host proxying `tools/call` back to the app's own MCP
 *  server — is served (see the `tools/call` branch below). Nothing else is:
 *  `resources` reads, `openLinks`, `downloadFile` and `updateModelContext` all
 *  stay absent until they are actually implemented. */
const HOST_CAPABILITIES: Record<string, unknown> = { serverTools: {} };

/** How much room the app has. The ext-apps schema requires EITHER `width` or
 *  `maxWidth`, and EITHER `height` or `maxHeight` — the pairs are unions, not
 *  free-form. */
export interface McpAppContainerDimensions {
  width?: number;
  maxWidth?: number;
  height?: number;
  maxHeight?: number;
}

export interface McpAppHostContext {
  /** The raw MCP `CallToolResult` this app was opened for. Delivered to the app
   *  once it reports itself initialized. */
  toolResult?: unknown;
  /** Colour scheme to advertise; BOS's chat surface is dark. */
  theme?: "light" | "dark";
  /** Pixel room the app has, so it can lay itself out rather than guess. */
  containerDimensions?: McpAppContainerDimensions;
}

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

/** A tool call the app asked the host to make on its behalf. The reducer is
 *  pure, so it cannot perform it — the transport does, and answers with
 *  `toolCallResponse`/`toolCallError` when it settles. */
export interface HostToolCall {
  /** The app's JSON-RPC request id, to correlate the answer. */
  id: number | string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface HostReaction {
  /** Messages to post into the app frame, in order. */
  post: JsonRpcMessage[];
  /** A tool call for the transport to perform and answer asynchronously. */
  call?: HostToolCall;
  /** Set when the app asked the host to resize its frame. */
  resize?: { width?: number; height?: number };
  /** Set once the app reports itself initialized. Until then its notification
   *  handlers are not attached (they are registered during `connect()`), so
   *  anything the host pushes earlier races the handshake and is dropped. */
  ready?: true;
}

const NOTHING: HostReaction = { post: [] };

// Frame sizing. An MCP app measures its own content and reports it with
// `ui/notifications/size-changed`; `App.setupSizeChangedNotifications` drives
// that from a ResizeObserver, so it re-reports whenever the content changes —
// filtering a list, expanding a row. The host's job is to BE that height, which
// is what makes the frame feel like part of the message rather than a window
// onto something larger.
//
// The bounds are not a layout opinion, they are guards. The floor keeps the
// frame usable while an app is still laying out (apps report 0 transiently).
// The ceiling exists because the document is third-party: honouring a reported
// 10_000_000px would make the conversation unscrollable. Past the ceiling the
// app scrolls internally, which is the same graceful degradation an oversized
// image gets.
export const MIN_FRAME_HEIGHT = 80;
export const MAX_FRAME_HEIGHT = 4096;
/** Height to show before the app has measured itself. */
export const DEFAULT_FRAME_HEIGHT = 360;

/** The pixel height to give a frame for an app-reported measurement. */
export function frameHeight(reported: number): number {
  if (!Number.isFinite(reported) || reported <= 0) return MIN_FRAME_HEIGHT;
  return Math.max(MIN_FRAME_HEIGHT, Math.min(MAX_FRAME_HEIGHT, Math.ceil(reported)));
}

/** What to tell an app about the room it has, given the frame's measured width.
 *
 *  Width is concrete; height is a MAXIMUM. That asymmetry is deliberate: the app
 *  decides its own height and reports it back with `size-changed` (which the
 *  frame then adopts), so pinning a `height` here would ask it to lay out to a
 *  box that is about to change. A width of zero or worse is a measurement that
 *  has not happened yet — send no width rather than a false one. */
export function containerDimensionsFor(width: number): McpAppContainerDimensions {
  const usable = Number.isFinite(width) && width > 0;
  return {
    ...(usable ? { width: Math.round(width) } : {}),
    maxHeight: MAX_FRAME_HEIGHT,
  };
}

/** Tell an already-initialized app that its context changed (the frame was
 *  resized, the window was resized). A NOTIFICATION: giving it an id would make
 *  the app try to answer a message that expects no answer. */
export function hostContextChangedNotification(patch: Partial<{
  containerDimensions: McpAppContainerDimensions;
  theme: "light" | "dark";
}>): JsonRpcMessage {
  return { jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: patch };
}

/** The answer to a proxied `tools/call`, carrying the server's raw
 *  `CallToolResult` — an app is an MCP client and reads `structuredContent` and
 *  `isError` off it directly, so nothing may be flattened on the way back. */
export function toolCallResponse(id: number | string, result: unknown): JsonRpcMessage {
  return { jsonrpc: "2.0", id, result };
}

/** A proxied call that could not be made at all.
 *
 *  A JSON-RPC error, NOT `{result: {isError: true}}`: the app distinguishes "the
 *  tool ran and reported a failure" from "the call never happened", and only the
 *  error form rejects its promise. */
export function toolCallError(id: number | string, message: string): JsonRpcMessage {
  return { jsonrpc: "2.0", id, error: { code: -32603, message } };
}

/** Rebuild the MCP `CallToolResult` an app expects from the payload BOS carried
 *  across. An app reads its data from `structuredContent` when the tool declares
 *  an outputSchema, and its summary from the text block — so both are restored,
 *  in the shape the app's own server produced. */
export function toolResultFromPayload(payload: { text?: string; structured?: unknown }): unknown {
  const hasText = typeof payload.text === "string";
  if (!hasText && payload.structured === undefined) return undefined;
  return {
    content: hasText ? [{ type: "text", text: payload.text }] : [],
    ...(payload.structured === undefined ? {} : { structuredContent: payload.structured }),
  };
}

/** The notification that hands an app the tool result it was opened for. */
export function toolResultNotification(toolResult: unknown): JsonRpcMessage {
  return { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: toolResult as never };
}

function isJsonRpc(value: unknown): value is JsonRpcMessage {
  return (
    !!value &&
    typeof value === "object" &&
    (value as { jsonrpc?: unknown }).jsonrpc === "2.0" &&
    typeof (value as { method?: unknown }).method === "string"
  );
}

function initializeResult(requested: unknown, ctx: McpAppHostContext): Record<string, unknown> {
  // Every one of these four keys is required by the app's own schema — the
  // inner fields are optional, the keys are not. Dropping one makes the app
  // throw during connect and show "Connection Error".
  return {
    protocolVersion: typeof requested === "string" && requested ? requested : MCP_APPS_PROTOCOL_VERSION,
    hostInfo: { ...HOST_INFO },
    hostCapabilities: { ...HOST_CAPABILITIES },
    hostContext: {
      theme: ctx.theme ?? "dark",
      displayMode: "inline",
      platform: "web",
      userAgent: HOST_INFO.name,
      ...(ctx.containerDimensions ? { containerDimensions: ctx.containerDimensions } : {}),
    },
  };
}

/** Reduce one message from a framed app into what the host should do about it.
 *
 *  Never throws: the frame shares `window` with every other postMessage sender
 *  on the page, so unrecognised traffic must be inert rather than fatal. */
export function handleAppMessage(raw: unknown, ctx: McpAppHostContext): HostReaction {
  if (!isJsonRpc(raw)) return NOTHING;
  const { id, method, params } = raw;
  const isRequest = id !== undefined && id !== null;

  switch (method) {
    case "ui/initialize":
      if (!isRequest) return NOTHING;
      return {
        post: [
          {
            jsonrpc: "2.0",
            id,
            result: initializeResult((params as { protocolVersion?: unknown } | undefined)?.protocolVersion, ctx),
          },
        ],
      };

    case "ui/notifications/initialized":
      // The handshake is complete; hand over the data the app was opened for,
      // and let the transport know it may now push context updates.
      return ctx.toolResult === undefined
        ? { post: [], ready: true }
        : { post: [toolResultNotification(ctx.toolResult)], ready: true };

    case "ui/notifications/size-changed": {
      const p = (params ?? {}) as { width?: unknown; height?: unknown };
      return {
        post: [],
        resize: {
          ...(typeof p.width === "number" ? { width: p.width } : {}),
          ...(typeof p.height === "number" ? { height: p.height } : {}),
        },
      };
    }

    case "tools/call": {
      // The app cannot reach BOS's API itself — the frame is sandboxed without
      // allow-same-origin, so its origin is opaque and `fetch("/api/…")` is
      // blocked. It asks the host, which is same-origin, to make the call.
      if (!isRequest) return NOTHING;
      const p = (params ?? {}) as { name?: unknown; arguments?: unknown };
      if (typeof p.name !== "string" || !p.name) {
        return { post: [{ jsonrpc: "2.0", id, error: { code: -32602, message: "tools/call requires a tool name" } }] };
      }
      const args = p.arguments && typeof p.arguments === "object" && !Array.isArray(p.arguments)
        ? (p.arguments as Record<string, unknown>)
        : {};
      // Nothing posted yet: a placeholder answer would settle the app's promise
      // with a non-answer. The transport replies when the call settles.
      return { post: [], call: { id, name: p.name, arguments: args } };
    }

    case "ping":
      return isRequest ? { post: [{ jsonrpc: "2.0", id, result: {} }] } : NOTHING;

    default:
      // A REQUEST must be answered even when unsupported: an unanswered request
      // leaves the app awaiting a promise that never settles, which is the same
      // dead end as having no host listener at all. A NOTIFICATION must NOT be
      // answered — replying to one is a protocol violation.
      if (!isRequest) return NOTHING;
      return {
        post: [{ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not supported by this host: ${method}` } }],
      };
  }
}
