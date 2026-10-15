// MCP tools may return interactive HTML. Two conventions exist and BOS supports
// both; the MCP client encodes either into one marker string so the chat
// renderer can show it in a sandboxed iframe. Shared by server (gateway.ts) and
// client (renderer) — keep this file framework-free and Node-free.
//
//   mcp-ui    — the tool result EMBEDS the document, as a `resource` content
//               item with an html mime type (`html`) or a URL (`url`).
//   MCP Apps  — the tool DECLARES `_meta.ui.resourceUri`, a `ui://…` resource
//               the host fetches separately with `resources/read` (`resource`).
//
// The MCP Apps branch deliberately carries a REFERENCE, not the document. This
// string is the tool result: the model reads it, and it is persisted with the
// conversation. A real MCP app's single-file bundle runs to hundreds of
// kilobytes of markup the model cannot act on, so the renderer fetches it on
// demand (GET /api/mcp/ui) and only `text` — the tool's own output — is spent
// on context.

export const MCPUI_MARKER = "MCP-UI";

export interface McpUiResourceRef {
  /** The MCP server the resource lives on, as configured in BOS. */
  server: string;
  /** The `ui://…` resource URI the tool declared. */
  uri: string;
}

export interface McpUiPayload {
  /** mcp-ui: the document itself, inlined by the tool result. */
  html?: string;
  /** mcp-ui: an external URL to frame. */
  url?: string;
  /** MCP Apps: the resource to fetch when the card renders. */
  resource?: McpUiResourceRef;
  /** The tool's own text output — what the model reads, and what the host hands
   *  the app as its `ui/notifications/tool-result`. */
  text?: string;
  /** The tool's `structuredContent`, when it declared an outputSchema. An MCP
   *  app reads its data from here, not from `text`, so the host must carry it
   *  across or the app renders framed, connected and empty. */
  structured?: unknown;
  /** The tool that produced this payload. */
  tool?: string;
}

export function encodeMcpUi(payload: McpUiPayload): string {
  return MCPUI_MARKER + JSON.stringify(payload);
}

export function parseMcpUi(value: string): McpUiPayload | null {
  if (typeof value !== "string" || !value.startsWith(MCPUI_MARKER)) return null;
  try {
    const p = JSON.parse(value.slice(MCPUI_MARKER.length)) as McpUiPayload;
    return p.html || p.url || p.resource?.uri ? p : null;
  } catch {
    return null;
  }
}

/** The `ui://…` resource a tool definition declares, if any.
 *
 *  Both spellings are live: `_meta.ui.resourceUri` is the current form and
 *  `_meta["ui/resourceUri"]` the deprecated one, and `registerAppTool` in
 *  @modelcontextprotocol/ext-apps writes BOTH so older hosts keep working. A
 *  host that reads only one of them silently ignores half the servers in the
 *  wild. */
export function declaredUiResource(meta: unknown): string | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  const m = meta as { ui?: { resourceUri?: unknown }; "ui/resourceUri"?: unknown };
  const nested = m.ui?.resourceUri;
  if (typeof nested === "string" && nested) return nested;
  const flat = m["ui/resourceUri"];
  if (typeof flat === "string" && flat) return flat;
  return undefined;
}
