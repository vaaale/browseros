import "server-only";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { BosStdioClientTransport } from "./stdio-transport";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";
import type { McpServerConfig, McpProbeResult } from "./types";
import type { Attachment } from "@/lib/assistant/messages";
import type { McpUiPayload } from "./ui";
import { parseUrlOrNull } from "@/lib/safe-parse";
import { logger } from "@/lib/logging";

const CONNECT_TIMEOUT_MS = 8000;
// Spawning a stdio server (e.g. `claude mcp serve`) can take longer to boot.
const STDIO_CONNECT_TIMEOUT_MS = 30_000;
let stdioConnectTimeoutMs = STDIO_CONNECT_TIMEOUT_MS;

/** Test seam: a stdio connect's bound (a 30 s wait has no place in the unit
 *  suite). `null` restores it. */
export function _setStdioConnectTimeoutMsForTests(ms: number | null): void {
  stdioConnectTimeoutMs = ms ?? STDIO_CONNECT_TIMEOUT_MS;
}


function label(cfg: McpServerConfig): string {
  return cfg.name || cfg.endpoint || cfg.command || "mcp";
}

function stdioTransport(cfg: McpServerConfig): Transport {
  // Prefer the structured command + args (the standard MCP config shape, e.g.
  // command: "docker", args: ["run", …]); fall back to parsing a command line from
  // `endpoint` for older configs.
  let command = cfg.command?.trim();
  let args = cfg.args ?? [];
  if (!command) {
    const parts = (cfg.endpoint ?? "").trim().split(/\s+/).filter(Boolean);
    command = parts[0];
    args = parts.slice(1);
  }
  if (!command) throw new Error('stdio transport requires a command (e.g. "docker" or "claude mcp serve")');
  // On the process helper, not the SDK's StdioClientTransport (spec 058): the
  // server runs as a child of the helper, and its environment is the SDK's
  // default plus `cfg.env`, as before.
  return new BosStdioClientTransport({
    command,
    args,
    cwd: cfg.cwd || process.cwd(),
    env: cfg.env ?? {},
  });
}

// http/sse: the bearer convenience token plus any custom headers (custom wins).
function httpHeaders(cfg: McpServerConfig): Record<string, string> | undefined {
  const headers: Record<string, string> = {
    ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
    ...(cfg.headers ?? {}),
  };
  return Object.keys(headers).length > 0 ? headers : undefined;
}

// MCP Apps (SEP-1865) capability negotiation. A server is expected to consult
// this before deciding whether to expose an app-enhanced tool or a text-only
// one (`getUiCapability` in @modelcontextprotocol/ext-apps reads exactly this
// key), so a host that renders apps but never advertises it silently gets the
// text-only branch — with nothing in either side's log to explain the missing UI.
const MCP_APPS_CAPABILITY: ClientCapabilities = {
  extensions: {
    "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
  },
};

/** A client closed right after a stop must still deliver the stop: the SDK
 *  sends `notifications/cancelled` without awaiting it, and a close that
 *  lands first aborts that send (an HTTP POST in flight) — the server never
 *  learns the call was stopped and runs it to the end. So close() waits for
 *  every notification already being sent. Requests are not waited for: a
 *  request's send can last as long as its answer. The send's own outcome still
 *  goes to the SDK, which reports a failure; this only observes it settle. */
function deliverNotificationsBeforeClose(transport: Transport): Transport {
  const sending = new Set<Promise<unknown>>();
  const send = transport.send.bind(transport);
  const close = transport.close.bind(transport);
  transport.send = (message, options) => {
    const sent = send(message, options);
    if (!("id" in message)) {
      const settled = Promise.allSettled([sent]);
      sending.add(settled);
      void settled.then(() => sending.delete(settled));
    }
    return sent;
  };
  transport.close = async () => {
    await Promise.allSettled([...sending]);
    await close();
  };
  return transport;
}

/** Connect, or fail after `ms` — and then CLOSE what the connect started: a
 *  stdio child started by a connect that timed out otherwise runs until BOS
 *  exits (062 A-4). The timer is cleared either way. */
async function connectWithin(client: Client, transport: Transport, ms: number, what: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  const connecting = client.connect(transport);
  try {
    const first = await Promise.race([connecting.then(() => "connected" as const), timedOut]);
    if (first === "connected") return;
  } finally {
    clearTimeout(timer);
  }
  // The connect is abandoned: closing the transport ends its child, and
  // rejects the connect still pending — which is the outcome we already have.
  void connecting.then(
    () => undefined,
    (err: unknown) => logger().info("mcp.client", `${what}: the abandoned connect ended`, { error: (err as Error).message }),
  );
  try {
    await transport.close();
  } catch (err) {
    logger().warn("mcp.client", `${what}: closing the connect that timed out failed`, { error: (err as Error).message });
  }
  throw new Error(`${what} timed out after ${ms}ms`);
}

export async function connectMcpClient(cfg: McpServerConfig): Promise<Client> {
  const client = new Client({ name: "browseros", version: "0.1.0" }, { capabilities: MCP_APPS_CAPABILITY });
  let transport: Transport;
  let timeout = CONNECT_TIMEOUT_MS;
  if (cfg.transport === "stdio") {
    transport = stdioTransport(cfg);
    timeout = stdioConnectTimeoutMs;
  } else {
    if (!cfg.endpoint) throw new Error("http/sse transport requires an endpoint URL");
    const url = new URL(cfg.endpoint);
    const headers = httpHeaders(cfg);
    transport =
      cfg.transport === "sse"
        ? new SSEClientTransport(url, { requestInit: headers ? { headers } : undefined })
        : new StreamableHTTPClientTransport(url, { requestInit: headers ? { headers } : undefined });
  }
  await connectWithin(client, deliverNotificationsBeforeClose(transport), timeout, `MCP connect to ${label(cfg)}`);
  return client;
}

interface ContentItem {
  type: string;
  text?: string;
  /** `image`/`audio` content: raw base64, no `data:` URI prefix (MCP spec). */
  data?: string;
  mimeType?: string;
  resource?: { uri?: string; mimeType?: string; text?: string };
}

/** A tool result split into what the model READS and what it SEES. */
export interface McpResultContent {
  /** The string handed to the model as the tool result. Never carries image bytes. */
  text: string;
  /** Images lifted out of the result, in the order the server returned them. */
  attachments: Attachment[];
  inlineUi?: Pick<McpUiPayload, "html" | "url">;
}

// MCP and the Messages API spell an image differently — MCP content is flat
// (`{type:"image", data, mimeType}`), an Anthropic image block nests its source
// (`{type:"image", source:{type:"base64", media_type, data}}`). Rewrapping is
// the HOST's job, and skipping it is not a no-op: the image falls through to the
// `JSON.stringify` tail below and the base64 enters the model's context as text
// — unreadable to the model and 15-25k tokens per screenshot. BOS's own
// `Attachment` is the intermediate shape; model-turn.ts renders it per provider.
function imageAttachments(content: ContentItem[]): Attachment[] {
  const out: Attachment[] = [];
  for (const item of content) {
    if (item?.type !== "image" || typeof item.data !== "string" || !item.data) continue;
    out.push({ type: "image", mimeType: item.mimeType || "image/png", data: item.data });
  }
  return out;
}

// What the model is told when a tool returned ONLY images. An empty string would
// read as "the call did nothing"; the raw result would be the base64 again.
function describeImages(attachments: Attachment[]): string {
  const kinds = [...new Set(attachments.map((a) => a.mimeType))].join(", ");
  return attachments.length === 1
    ? `[1 image (${kinds}) returned — it is attached to this result, visible to you and shown in the chat.]`
    : `[${attachments.length} images (${kinds}) returned — they are attached to this result, visible to you and shown in the chat.]`;
}

function inlineUiFrom(content: ContentItem[]): McpResultContent["inlineUi"] {
  for (const item of content) {
    if (item?.type !== "resource" || !item.resource) continue;
    const { uri = "", mimeType = "", text } = item.resource;
    if (!mimeType.includes("html") && !uri.startsWith("ui://")) continue;
    if (text) return { html: text };
    const url = parseUrlOrNull(uri);
    if (url?.protocol === "http:" || url?.protocol === "https:") return { url: url.href };
  }
  return undefined;
}

export function extractContent(result: unknown): McpResultContent {
  const r = result as { content?: ContentItem[]; structuredContent?: unknown };
  if (Array.isArray(r?.content)) {
    const attachments = imageAttachments(r.content);
    const text = r.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
    const inlineUi = inlineUiFrom(r.content);
    if (inlineUi) return { text, attachments, inlineUi };
    if (text) return { text, attachments };
    if (r?.structuredContent !== undefined) return { text: JSON.stringify(r.structuredContent), attachments };
    // Only now may we fall back to the whole result — and only when no image was
    // lifted out of it, or we would be re-serializing the bytes we just removed.
    if (attachments.length) return { text: describeImages(attachments), attachments };
  }
  if (r?.structuredContent !== undefined) return { text: JSON.stringify(r.structuredContent), attachments: [] };
  return { text: JSON.stringify(result), attachments: [] };
}

/** Text-only view of a tool result, for callers that cannot carry an attachment
 *  (the Claude Code harness). An image-only
 *  result reads as its description rather than as a wall of base64. */
export function extractText(result: unknown): string {
  const content = extractContent(result);
  return content.inlineUi && !content.text ? "[MCP app returned.]" : content.text;
}

/** Connectivity check used by the management API and dev studio. */
export async function probeMcpServer(cfg: McpServerConfig): Promise<McpProbeResult> {
  let client: Client;
  try {
    client = await connectMcpClient(cfg);
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  try {
    const { tools } = await client.listTools();
    return { ok: true, tools: tools.map((t) => t.name) };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  } finally {
    // The probe already has its answer; a failure to close it afterwards is
    // reported, not allowed to replace that answer.
    await client.close().catch((err: unknown) =>
      console.warn(`[BOS][MCP] closing the probe client for ${cfg.name} failed:`, err),
    );
  }
}
