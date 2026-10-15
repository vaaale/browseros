import "server-only";
import { connectMcpClient, extractContent } from "./client";
import { listMcpServers } from "./store";
import { makeToolMatcher } from "./match";
import { validateToolArguments } from "./validate";
import { declaredUiResource, encodeMcpUi } from "./ui";
import { isAllowed } from "@/lib/agent/capabilities";
import { getAgent } from "@/lib/agent/subagents/store";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpServerConfig, McpToolDescriptor } from "./types";
import type { Attachment } from "@/lib/assistant/messages";

type ArgumentAdapter = (args: Record<string, unknown>) => Record<string, unknown>;

const argumentAdapters: Record<string, ArgumentAdapter> = {};

function applyAdapter(server: string, tool: string, args: Record<string, unknown>): Record<string, unknown> {
  const adapter = argumentAdapters[`${server}.${tool}`];
  return adapter ? adapter(args) : args;
}

/** Close a per-call client. Failing to close is a real fault — a leaked stdio
 *  child or socket — but not one the caller can act on, so it is contained here
 *  and reported with its cause rather than swallowed (§1.2). */
async function closeQuietly(client: { close(): Promise<void> }, cfg: McpServerConfig): Promise<void> {
  try {
    await client.close();
  } catch (err) {
    console.warn(`[BOS][MCP] closing ${cfg.name} failed: ${(err as Error).message}`);
  }
}

// The MCP tool gateway (014-mcp-tool-gateway). Instead of dumping every server's
// tools into the agent's context, the agent gets a tiny fixed tool set that
// discovers tools (find/list, WITH schemas) and calls them on demand. All entry
// points enforce the active agent's MCP server allowlist (011).

const CACHE_TTL_MS = 60_000;
const toolCache = new Map<string, { at: number; tools: McpToolDescriptor[] }>();

// The servers the given agent may use (unset/empty allowlist = all). Matches by
// name or endpoint so legacy endpoint-based allowlists keep working. `agentId` is
// required — there is no global active-agent fallback; a missing id is a bug.
export async function allowedServers(agentId?: string): Promise<McpServerConfig[]> {
  const id = (agentId ?? "").trim();
  if (!id) throw new Error("MCP gateway requires an agentId (no active-agent fallback).");
  const agent = await getAgent(id);
  const allow = agent?.mcp;
  const all = await listMcpServers();
  return all.filter((s) => isAllowed(allow, s.name, s.endpoint ?? ""));
}

// Tools for one server, with a short-TTL cache so repeated find/list/call within a
// window don't reconnect each time. Resilient: a bad server returns an error, not a throw.
async function toolsForServer(cfg: McpServerConfig): Promise<{ tools?: McpToolDescriptor[]; error?: string }> {
  const now = Date.now();
  // Evict expired entries so servers that are never queried again don't pin
  // their tool lists in memory forever (the TTL check below is lookup-only).
  for (const [name, entry] of toolCache) {
    if (now - entry.at >= CACHE_TTL_MS) toolCache.delete(name);
  }
  const hit = toolCache.get(cfg.name);
  if (hit && now - hit.at < CACHE_TTL_MS) return { tools: hit.tools };
  let client;
  try {
    client = await connectMcpClient(cfg);
  } catch (err) {
    return { error: (err as Error).message };
  }
  try {
    const { tools } = await client.listTools();
    const descs: McpToolDescriptor[] = tools.map((t) => ({
      server: cfg.name,
      name: t.name,
      description: t.description,
      schema: t.inputSchema,
    }));
    toolCache.set(cfg.name, { at: Date.now(), tools: descs });
    return { tools: descs };
  } catch (err) {
    return { error: (err as Error).message };
  } finally {
    await closeQuietly(client, cfg);
  }
}

/** List a single server's tools (with schemas), enforcing the agent's allowlist. */
export async function listServerTools(
  server: string,
  agentId?: string,
): Promise<{ tools?: McpToolDescriptor[]; error?: string }> {
  const cfg = (await allowedServers(agentId)).find((s) => s.name === server);
  if (!cfg) return { error: `No MCP server "${server}" available to this agent.` };
  return toolsForServer(cfg);
}

/** Search tools across all of the agent's allowed servers. */
export async function findTools(
  query: string,
  agentId?: string,
): Promise<{ tools: McpToolDescriptor[]; errors?: Record<string, string> }> {
  const servers = await allowedServers(agentId);
  const match = makeToolMatcher(query);
  const tools: McpToolDescriptor[] = [];
  const errors: Record<string, string> = {};
  for (const s of servers) {
    const res = await toolsForServer(s);
    if (res.tools) tools.push(...res.tools.filter(match));
    else if (res.error) errors[s.name] = res.error;
  }
  return Object.keys(errors).length ? { tools, errors } : { tools };
}

/** Get the inputSchema for a single tool on a server. */
export async function getToolSchema(
  server: string,
  tool: string,
  agentId?: string,
): Promise<{ schema?: unknown; error?: string }> {
  const res = await listServerTools(server, agentId);
  if (res.error) return { error: res.error };
  const found = res.tools?.find((t) => t.name === tool);
  if (!found) return { error: `Tool '${tool}' not found on MCP server '${server}'` };
  return { schema: found.schema };
}

/** Execute a tool and return the server's raw `CallToolResult`, enforcing the
 *  agent's allowlist.
 *
 *  This is the one place the call policy lives — allowlist, tool lookup, schema
 *  validation, per-tool adapter, timeout. `callServerTool` (agent-facing, string
 *  result) and the MCP app proxy (`/api/mcp/ui/call`, raw result) both go
 *  through it rather than each carrying a copy: duplicating a GATE is the thing
 *  that eventually lets one copy drift into a softer door. */
export async function callServerToolRaw(
  server: string,
  tool: string,
  args: Record<string, unknown>,
  agentId?: string,
): Promise<{ result?: CallToolResult; toolMeta?: unknown; error?: string }> {
  const cfg = (await allowedServers(agentId)).find((s) => s.name === server);
  if (!cfg) return { error: `No MCP server "${server}" available to this agent.` };

  const toolArgs = args ?? {};

  let client;
  try {
    client = await connectMcpClient(cfg);
  } catch (err) {
    return { error: (err as Error).message };
  }
  try {
    const { tools } = await client.listTools();
    const toolDef = tools.find((t) => t.name === tool);
    if (!toolDef) {
      return { error: `Tool '${tool}' not found on MCP server '${server}'` };
    }

    const validation = validateToolArguments(server, tool, toolDef.inputSchema, toolArgs);
    if (!validation.valid) {
      return { error: `Invalid arguments for ${server}.${tool}: ${validation.error}` };
    }

    const adaptedArgs = applyAdapter(server, tool, toolArgs);

    const res = await client.callTool(
      { name: tool, arguments: adaptedArgs },
      undefined,
      { timeout: 280_000, resetTimeoutOnProgress: true },
    );
    return { result: res as CallToolResult, toolMeta: toolDef._meta };
  } catch (err) {
    return { error: (err as Error).message };
  } finally {
    await closeQuietly(client, cfg);
  }
}

/** Execute a tool on a server, enforcing the agent's allowlist.
 *  `args` must be a JSON object matching the tool's MCP inputSchema.
 *  The proxy validates against the schema and forwards unchanged (after any
 *  registered per-tool adapter). */
export async function callServerTool(
  server: string,
  tool: string,
  args: Record<string, unknown>,
  agentId?: string,
): Promise<{ result?: string; attachments?: Attachment[]; error?: string }> {
  const { result, toolMeta, error } = await callServerToolRaw(server, tool, args, agentId);
  if (error !== undefined || !result) return { error: error ?? "MCP tool returned no result." };

  // Images travel OUT OF BAND of the model-facing string (see extractContent):
  // `result` never carries their bytes, so the caller must forward these or the
  // image is lost — which is the whole failure this split exists to prevent.
  const content = extractContent(result);
  const attachments = content.attachments.length ? { attachments: content.attachments } : {};

  // MCP Apps (SEP-1865): the tool declares its UI rather than embedding it.
  // Encode a reference — the renderer fetches the document itself, so the
  // model's context is not spent on markup (see ui.ts).
  const uiResource = declaredUiResource(toolMeta);
  if (uiResource) {
    return {
      result: encodeMcpUi({
        resource: { server, uri: uiResource },
        text: content.text,
        ...(result.structuredContent === undefined ? {} : { structured: result.structuredContent }),
        tool,
      }),
      ...attachments,
    };
  }

  return { result: content.text, ...attachments };
}

/** Read one resource from a server, enforcing the agent's allowlist.
 *
 *  This is the second half of MCP Apps: `callServerTool` returns a reference and
 *  the chat card resolves it here when it renders, via GET /api/mcp/ui. Only
 *  text resources are meaningful for a UI document; a binary blob is reported as
 *  an error rather than silently rendering blank. */
export async function readServerResource(
  server: string,
  uri: string,
  agentId?: string,
): Promise<{ html?: string; mimeType?: string; meta?: unknown; error?: string }> {
  const cfg = (await allowedServers(agentId)).find((s) => s.name === server);
  if (!cfg) return { error: `No MCP server "${server}" available to this agent.` };

  let client;
  try {
    client = await connectMcpClient(cfg);
  } catch (err) {
    return { error: (err as Error).message };
  }
  try {
    const res = await client.readResource({ uri }, { timeout: 60_000, resetTimeoutOnProgress: true });
    // A UI resource is a text document. A `blob` content item is a binary
    // resource and cannot be framed — say so rather than render an empty box.
    const item = res.contents?.find((c) => "text" in c && typeof c.text === "string");
    if (!item) return { error: `Resource '${uri}' on '${server}' returned no text content.` };
    return { html: (item as { text: string }).text, mimeType: item.mimeType, meta: item._meta };
  } catch (err) {
    return { error: (err as Error).message };
  } finally {
    await closeQuietly(client, cfg);
  }
}
