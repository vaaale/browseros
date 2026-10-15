import "server-only";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";
import type { McpServerConfig, McpProbeResult } from "./types";
import type { Attachment } from "@/lib/assistant/messages";
import { encodeMcpUi } from "./ui";

// CopilotKit's expected MCP client shape (see @copilotkit/runtime mcp-tools-utils).
interface CopilotMcpTool {
  description?: string;
  schema?: { parameters?: { properties?: Record<string, unknown>; required?: string[]; jsonSchema?: Record<string, unknown> } };
  execute(params: unknown): Promise<unknown>;
}
export interface CopilotMcpClient {
  tools(): Promise<Record<string, CopilotMcpTool>>;
  close?(): Promise<void>;
}

const CONNECT_TIMEOUT_MS = 8000;
// Spawning a stdio server (e.g. `claude mcp serve`) can take longer to boot.
const STDIO_CONNECT_TIMEOUT_MS = 30_000;

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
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
  return new StdioClientTransport({
    command,
    args,
    cwd: cfg.cwd || process.cwd(),
    env: { ...getDefaultEnvironment(), ...(cfg.env ?? {}) },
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

export async function connectMcpClient(cfg: McpServerConfig): Promise<Client> {
  const client = new Client({ name: "browseros", version: "0.1.0" }, { capabilities: MCP_APPS_CAPABILITY });
  let transport: Transport;
  let timeout = CONNECT_TIMEOUT_MS;
  if (cfg.transport === "stdio") {
    transport = stdioTransport(cfg);
    timeout = STDIO_CONNECT_TIMEOUT_MS;
  } else {
    if (!cfg.endpoint) throw new Error("http/sse transport requires an endpoint URL");
    const url = new URL(cfg.endpoint);
    const headers = httpHeaders(cfg);
    transport =
      cfg.transport === "sse"
        ? new SSEClientTransport(url, { requestInit: headers ? { headers } : undefined })
        : new StreamableHTTPClientTransport(url, { requestInit: headers ? { headers } : undefined });
  }
  await withTimeout(client.connect(transport), timeout, `MCP connect to ${label(cfg)}`);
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

export function extractContent(result: unknown): McpResultContent {
  const r = result as { content?: ContentItem[]; structuredContent?: unknown };
  if (Array.isArray(r?.content)) {
    // MCP-UI: surface an interactive HTML resource for iframe rendering.
    for (const item of r.content) {
      if (item?.type === "resource" && item.resource) {
        const { uri = "", mimeType = "", text } = item.resource;
        if (mimeType.includes("html") || uri.startsWith("ui://")) {
          if (text) return { text: encodeMcpUi({ html: text }), attachments: [] };
          if (uri.startsWith("http")) return { text: encodeMcpUi({ url: uri }), attachments: [] };
        }
      }
    }
    const attachments = imageAttachments(r.content);
    const text = r.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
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
 *  (the CopilotKit client below, the Claude Code harness probe). An image-only
 *  result reads as its description rather than as a wall of base64. */
export function extractText(result: unknown): string {
  return extractContent(result).text;
}

/**
 * Build a CopilotKit-compatible MCP client. Resilient by design: if the server
 * is unreachable, returns a client that simply exposes no tools so the agent
 * keeps working instead of failing the whole chat request.
 */
export async function createBosMcpClient(cfg: McpServerConfig): Promise<CopilotMcpClient> {
  let client: Client;
  try {
    client = await connectMcpClient(cfg);
  } catch (err) {
    console.warn(`[BOS][MCP] ${label(cfg)} unavailable: ${(err as Error).message}`);
    return { async tools() { return {}; } };
  }

  return {
    async tools() {
      try {
        const { tools } = await client.listTools();
        const map: Record<string, CopilotMcpTool> = {};
        for (const t of tools) {
          const schema = t.inputSchema as { properties?: Record<string, unknown>; required?: string[] } | undefined;
          map[t.name] = {
            description: t.description,
            schema: { parameters: { properties: schema?.properties, required: schema?.required, jsonSchema: t.inputSchema as Record<string, unknown> } },
            execute: async (params: unknown) => {
              // Generous timeout: harness tools like Claude Code's "Agent" run
              // autonomously for a while; reset the clock on progress pings.
              const res = await client.callTool(
                { name: t.name, arguments: (params as Record<string, unknown>) ?? {} },
                undefined,
                { timeout: 280_000, resetTimeoutOnProgress: true },
              );
              return extractText(res);
            },
          };
        }
        return map;
      } catch (err) {
        console.warn(`[BOS][MCP] listTools failed for ${label(cfg)}: ${(err as Error).message}`);
        return {};
      }
    },
    async close() {
      try {
        await client.close();
      } catch {
        /* ignore */
      }
    },
  };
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
    await client.close().catch(() => {});
  }
}
