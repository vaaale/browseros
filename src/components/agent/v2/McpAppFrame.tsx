"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import {
  DEFAULT_FRAME_HEIGHT,
  containerDimensionsFor,
  frameHeight,
  handleAppMessage,
  hostContextChangedNotification,
  toolCallError,
  toolCallResponse,
  toolResultFromPayload,
  type HostToolCall,
  type McpAppHostContext,
} from "@/lib/mcp/app-host";
import type { McpUiPayload } from "@/lib/mcp/ui";

// Renders an MCP app in a sandboxed frame and speaks the host side of the MCP
// Apps handshake to it (SEP-1865).
//
// Mounted by MessageListV2, INLINE IN THE ASSISTANT MESSAGE — the same surface
// an image attachment renders on. An app is the turn's answer, not a detail of
// the tool call that fetched it, and the tool card keeps only the trace.
//
// Two things a plain <iframe srcDoc> does not do, both of which an app needs:
//
//  1. FETCH. An MCP Apps tool returns a REFERENCE to a `ui://…` resource, not
//     the document (see lib/mcp/ui.ts — keeping hundreds of kilobytes of markup
//     out of the model's context is the point). The document is resolved here,
//     on render, through GET /api/mcp/ui.
//  2. ANSWER. The app posts a `ui/initialize` REQUEST to window.parent on mount
//     and renders nothing until it is answered. Framing without answering leaves
//     every compliant app on its "connecting" placeholder forever.
//
// The protocol itself lives in lib/mcp/app-host.ts, which is pure and tested
// without a DOM. This component is only the transport: which window to listen
// to, where to post, and how tall to be.

export function McpAppFrame({ ui, agentId }: { ui: McpUiPayload; agentId: string }) {
  const frame = useRef<HTMLIFrameElement | null>(null);
  const [html, setHtml] = useState<string | undefined>(ui.html);
  const [error, setError] = useState<string | null>(null);
  const [height, setHeight] = useState(DEFAULT_FRAME_HEIGHT);

  const { server, uri } = ui.resource ?? {};

  // Resolve the declared resource. `url` payloads (the mcp-ui external-URL
  // convention) and inline `html` need no fetch.
  useEffect(() => {
    if (!server || !uri || ui.html) return;
    let live = true;
    const params = new URLSearchParams({ server, uri, agent: agentId });
    // No synchronous setState here — both settle paths below set state, so the
    // error is cleared on success rather than by a cascading extra render.
    fetch(`/api/mcp/ui?${params}`)
      .then(async (r) => {
        const body = (await r.json()) as { html?: string; error?: string };
        if (!live) return;
        // An MCP server that cannot serve its own declared UI is a real failure
        // and is reported as one. Rendering a blank frame instead would read as
        // "the app is broken" with nothing pointing at the cause.
        if (body.error || !body.html) setError(body.error ?? `No content at ${uri}`);
        else {
          setHtml(body.html);
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (live) setError((e as Error).message);
      });
    return () => {
      live = false;
    };
  }, [server, uri, agentId, ui.html]);

  // The host end of the app's JSON-RPC channel.
  //
  // The context lives in a ref, not in state: the app asks for it once during
  // `ui/initialize`, and the frame's width changes far more often than that.
  // Re-creating the listener on every resize would tear down and re-attach the
  // channel mid-conversation; the ref lets the handler always read the current
  // value without re-subscribing.
  const ctxRef = useRef<McpAppHostContext>({});
  const readyRef = useRef(false);

  useEffect(() => {
    // The app is handed the tool's own output, shaped as the MCP CallToolResult
    // its server produced — summary text and structured data both.
    ctxRef.current.toolResult = toolResultFromPayload(ui);
  }, [ui]);

  // Perform a tool call the app asked for, and answer it. The app cannot make
  // this request itself — its frame is an opaque origin and cannot fetch BOS
  // APIs — so the host makes it on the app's behalf, scoped to the app's OWN
  // server (taken from the payload BOS encoded, never from the app) and through
  // the same agent allowlist as every other gateway call.
  const runToolCall = useCallback(
    async (call: HostToolCall, win: Window) => {
      const answer = async () => {
        if (!server) return toolCallError(call.id, "This app is not bound to an MCP server.");
        try {
          const res = await fetch("/api/mcp/ui/call", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ server, tool: call.name, arguments: call.arguments, agent: agentId }),
          });
          const body = (await res.json()) as { result?: unknown; error?: string };
          // An error here means the call never happened. Reporting it as a
          // successful result with `isError` would tell the app its tool ran and
          // failed, which is a different thing and leads it to render a tool
          // error rather than a connection problem.
          return body.error || body.result === undefined
            ? toolCallError(call.id, body.error ?? "MCP tool returned no result.")
            : toolCallResponse(call.id, body.result);
        } catch (e) {
          return toolCallError(call.id, (e as Error).message);
        }
      };
      // Always post something back: an unanswered request leaves the app's
      // promise pending forever, which in the reference app means a Refresh
      // button stuck on "Loading…".
      win.postMessage(await answer(), "*");
    },
    [server, agentId],
  );

  useEffect(() => {
    if (!html) return;
    readyRef.current = false;
    const onMessage = (event: MessageEvent) => {
      // The frame is sandboxed without allow-same-origin, so its origin is
      // "null" and cannot be matched. Identity by source window is the check
      // that actually holds — and it also ignores every other postMessage
      // sender sharing this page.
      const win = frame.current?.contentWindow;
      if (!win || event.source !== win) return;
      const { post, resize, ready, call } = handleAppMessage(event.data, ctxRef.current);
      for (const message of post) win.postMessage(message, "*");
      if (ready) readyRef.current = true;
      if (call) void runToolCall(call, win);
      // The frame takes the height the app measured for itself, so it reads as
      // part of the message rather than a window onto something taller. The app
      // re-reports as its content changes (ResizeObserver), so this tracks.
      if (resize?.height !== undefined) setHeight(frameHeight(resize.height));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [html, runToolCall]);

  // Tell the app how much room it has — at handshake time via the context above,
  // and afterwards as the frame is resized (window resize, chat pane resize), so
  // an app that lays out by available width can re-flow instead of guessing once.
  useEffect(() => {
    const el = frame.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const publish = (width: number) => {
      const dimensions = containerDimensionsFor(width);
      const previous = ctxRef.current.containerDimensions;
      ctxRef.current.containerDimensions = dimensions;
      // Only after `ui/notifications/initialized`: the app's notification
      // handlers are attached during connect(), so anything sent earlier is
      // dropped on the floor. Before that the value simply rides along in the
      // initialize result.
      if (!readyRef.current || previous?.width === dimensions.width) return;
      el.contentWindow?.postMessage(hostContextChangedNotification({ containerDimensions: dimensions }), "*");
    };
    publish(el.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width !== undefined) publish(width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [html]);

  if (error) {
    return (
      <div className="my-2 rounded-lg border border-red-500/30 bg-red-500/10 p-2 text-[11px] text-red-300">
        Could not load this MCP app{uri ? ` (${uri})` : ""}: {error}
      </div>
    );
  }

  if (!html && !ui.url) {
    return (
      <div className="my-2 flex items-center gap-1.5 text-[11px] text-white/40">
        <Loader2 size={10} className="animate-spin" /> loading app…
      </div>
    );
  }

  return (
    <iframe
      ref={frame}
      {...(html ? { srcDoc: html } : { src: ui.url })}
      // No allow-same-origin: the document comes from a third-party MCP server
      // and must stay in an opaque origin with no reach into BOS.
      sandbox="allow-scripts allow-forms allow-popups"
      style={{ height }}
      className="my-2 w-full rounded-lg border border-white/10 bg-white"
      title="MCP app"
      data-testid="mcp-app-frame"
    />
  );
}
