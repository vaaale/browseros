import "server-only";
import { extractContent } from "./client";
import { openSession, recentTools, rememberTools } from "./sessions";
import { listMcpServers } from "./store";
import { makeToolMatcher } from "./match";
import { validateToolArguments } from "./validate";
import { declaredUiResource, type McpUiPayload } from "./ui";
import { listPermits } from "@/lib/agent/agent-permissions";
import { agentOfRun } from "@/lib/agent/subagents/in-run-agents";
import { logger } from "@/lib/logging";
import { ErrorCode, McpError, type CallToolResult, type Progress, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Agent } from "@/lib/agent/subagents/types";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { McpServerConfig, McpToolDescriptor } from "./types";
import type { Attachment } from "@/lib/assistant/messages";

/** How long one call may go without an answer or a progress notification
 *  when its caller sets no limit — reset on every progress notification. */
export const MCP_CALL_TIMEOUT_MS = 280_000;

/** Who is calling the gateway (062 ADR-1). One shape for every entry point, so
 *  a caller cannot forget to name itself. */
export interface McpCaller {
  /** Whose MCP allow-list decides which servers may be reached. */
  agentId: string;
  /** Logged with every call: "assistant" | "api" | "mcp-app" | `item:<id>`. */
  caller: string;
  /** Resolves a headless run's in-memory (ephemeral) agent. */
  runId?: string;
}

/** A progress notification, as the server sent it. */
export type McpProgress = Progress;

export interface McpCallOptions extends McpCaller {
  /** Stops the call: it rejects with the signal's own reason. */
  signal?: AbortSignal;
  /** Every progress notification the server sends for this call. */
  onProgress?: (p: McpProgress) => void;
  /** Per request, reset on progress. Default MCP_CALL_TIMEOUT_MS. */
  timeoutMs?: number;
}

/** Why a call did not happen or did not finish — a tool that RAN and failed is
 *  a result (`isError: true`), never one of these. */
export type McpCallFailure =
  | { kind: "unknown-agent"; agentId: string }
  | { kind: "no-such-server"; server: string }
  /** `agentName` is the agent's display name — what Settings → Agents lists it by. */
  | { kind: "not-allowed"; server: string; agentId: string; agentName: string }
  | { kind: "connect"; server: string; cause: string }
  | { kind: "unknown-tool"; server: string; tool: string }
  | { kind: "invalid-arguments"; server: string; tool: string; detail: string }
  | { kind: "timeout"; server: string; tool: string; timeoutMs: number }
  | { kind: "server-exited"; server: string; tool: string; code: number | null; signal: string | null }
  | { kind: "call"; server: string; tool: string; cause: string };

export type McpRawOutcome =
  | { result: CallToolResult; toolMeta?: unknown; error?: undefined; failure?: undefined }
  | { error: string; failure: McpCallFailure; result?: undefined; toolMeta?: undefined };

/** THE wording of a failure — the `error` sentence every caller prints. A
 *  refusal names both sides and the fix (A-3). */
export function describeMcpFailure(f: McpCallFailure): string {
  switch (f.kind) {
    case "unknown-agent":
      return `no agent "${f.agentId}" — the MCP gateway resolves servers through an agent's allow-list`;
    case "no-such-server":
      return `no MCP server named "${f.server}" is configured (Settings → MCP Servers)`;
    case "not-allowed":
      return `MCP server "${f.server}" is not allowed for agent ${f.agentName} (${JSON.stringify(f.agentId)}) — allow it in Settings → Agents → ${f.agentName} → MCP`;
    case "connect":
      return f.cause;
    case "unknown-tool":
      return `Tool '${f.tool}' not found on MCP server '${f.server}'`;
    case "invalid-arguments":
      return `Invalid arguments for ${f.server}.${f.tool}: ${f.detail}`;
    case "timeout":
      return `MCP server "${f.server}" did not answer "${f.tool}" within ${f.timeoutMs} ms`;
    case "server-exited": {
      const how = f.signal ? `signal ${f.signal}` : `code ${f.code}`;
      return `MCP server "${f.server}" exited (${how}) while "${f.tool}" was running — its output is in BOS's server log`;
    }
    case "call":
      return f.cause;
  }
}

const REFUSALS: ReadonlySet<McpCallFailure["kind"]> = new Set(["unknown-agent", "no-such-server", "not-allowed"]);

/** The SDK request options for one call (062 ADR-1). */
export function mcpRequestOptions(opts: Pick<McpCallOptions, "signal" | "onProgress" | "timeoutMs">): RequestOptions {
  return {
    timeout: opts.timeoutMs ?? MCP_CALL_TIMEOUT_MS,
    resetTimeoutOnProgress: true,
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.onProgress ? { onprogress: opts.onProgress } : {}),
  };
}

type ArgumentAdapter = (args: Record<string, unknown>) => Record<string, unknown>;

const argumentAdapters: Record<string, ArgumentAdapter> = {};

function applyAdapter(server: string, tool: string, args: Record<string, unknown>): Record<string, unknown> {
  const adapter = argumentAdapters[`${server}.${tool}`];
  return adapter ? adapter(args) : args;
}

// The MCP tool gateway (014-mcp-tool-gateway). Instead of dumping every server's
// tools into the agent's context, the agent gets a tiny fixed tool set that
// discovers tools (find/list, WITH schemas) and calls them on demand. All entry
// points enforce the calling agent's MCP server allowlist (011).

/** The agent whose allow-list decides: a persisted one, or — for a headless
 *  run — the in-memory agent registered for that run under the same id (A-2).
 *  Undefined: no such agent, which is refused, never "every server". */
async function agentOf(who: McpCaller): Promise<Agent | undefined> {
  const id = (who.agentId ?? "").trim();
  if (!id) throw new Error("MCP gateway requires an agentId (no active-agent fallback).");
  return agentOfRun(id, who.runId);
}

/** THE rule (072): the agent's list, by name or endpoint — exactly the
 *  servers it names, none when it names none, for every kind of agent. */
const permits = (agent: Agent, s: McpServerConfig) => listPermits(agent.mcp, s.name, s.endpoint ?? "");

/** The servers the given agent may use: those its list names (072). Matches by name or endpoint
 *  so legacy endpoint-based allowlists keep working. An agent no one has is
 *  refused, by name. */
export async function allowedServers(who: McpCaller): Promise<McpServerConfig[]> {
  const agent = await agentOf(who);
  if (!agent) throw new Error(describeMcpFailure({ kind: "unknown-agent", agentId: who.agentId }));
  return (await listMcpServers()).filter((s) => permits(agent, s));
}

/** What a caller outside Settings is told about a server (062 ADR-4): its
 *  name, what it is for, and how it is reached — never its endpoint, bearer
 *  token, headers, command line or environment, which hold credentials. The
 *  agent's MCP tools and an item's `sdk.mcp.servers()` both answer this. */
export interface McpServerSummary {
  name: string;
  description?: string;
  transport: "http" | "sse" | "stdio";
}

export function serverSummary(s: McpServerConfig): McpServerSummary {
  return { name: s.name, ...(s.description ? { description: s.description } : {}), transport: s.transport ?? "http" };
}

/** THE resolution of one server for one caller, and its three refusals. */
async function serverFor(server: string, who: McpCaller): Promise<{ cfg: McpServerConfig } | { failure: McpCallFailure }> {
  const agent = await agentOf(who);
  if (!agent) return { failure: { kind: "unknown-agent", agentId: who.agentId } };
  const cfg = (await listMcpServers()).find((s) => s.name === server);
  if (!cfg) return { failure: { kind: "no-such-server", server } };
  if (!permits(agent, cfg)) {
    return { failure: { kind: "not-allowed", server, agentId: who.agentId, agentName: agent.name || who.agentId } };
  }
  return { cfg };
}

// Tools for one server, from discovery's short memory when it has them, so
// repeated find/list within a window don't reconnect each time. Resilient: a
// bad server returns an error, not a throw.
async function toolsForServer(cfg: McpServerConfig): Promise<{ tools?: McpToolDescriptor[]; error?: string }> {
  const describe = (tools: Tool[]): McpToolDescriptor[] =>
    tools.map((t) => ({ server: cfg.name, name: t.name, description: t.description, schema: t.inputSchema }));
  const recent = recentTools(cfg);
  if (recent) return { tools: describe(recent) };
  let session;
  try {
    session = await openSession(cfg);
  } catch (err) {
    return { error: (err as Error).message };
  }
  try {
    const tools = await session.tools();
    rememberTools(cfg, tools);
    return { tools: describe(tools) };
  } catch (err) {
    return { error: (err as Error).message };
  } finally {
    await session.release();
  }
}

/** List a single server's tools (with schemas), enforcing the agent's allowlist. */
export async function listServerTools(
  server: string,
  who: McpCaller,
): Promise<{ tools?: McpToolDescriptor[]; error?: string; failure?: McpCallFailure }> {
  const found = await serverFor(server, who);
  if ("failure" in found) return { error: describeMcpFailure(found.failure), failure: found.failure };
  return toolsForServer(found.cfg);
}

/** Search tools across all of the agent's allowed servers. */
export async function findTools(
  query: string,
  who: McpCaller,
): Promise<{ tools: McpToolDescriptor[]; errors?: Record<string, string>; error?: string; failure?: McpCallFailure }> {
  const agent = await agentOf(who);
  if (!agent) {
    const failure: McpCallFailure = { kind: "unknown-agent", agentId: who.agentId };
    return { tools: [], error: describeMcpFailure(failure), failure };
  }
  const servers = (await listMcpServers()).filter((s) => permits(agent, s));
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
  who: McpCaller,
): Promise<{ schema?: unknown; error?: string; failure?: McpCallFailure }> {
  const res = await listServerTools(server, who);
  if (res.error) return { error: res.error, ...(res.failure ? { failure: res.failure } : {}) };
  const found = res.tools?.find((t) => t.name === tool);
  if (!found) {
    const failure: McpCallFailure = { kind: "unknown-tool", server, tool };
    return { error: describeMcpFailure(failure), failure };
  }
  return { schema: found.schema };
}

const failed = (failure: McpCallFailure): McpRawOutcome => ({ error: describeMcpFailure(failure), failure });

/** What one call came to, for its log line. */
interface CallTrace {
  transport?: McpServerConfig["transport"];
  pooled?: boolean;
}

/** Execute a tool and return the server's raw `CallToolResult`, enforcing the
 *  agent's allowlist.
 *
 *  This is the one place the call policy lives — allowlist, tool lookup, schema
 *  validation, per-tool adapter, the caller's signal, progress and limit, and
 *  one log line per call. `callServerTool` (agent-facing, string result), the
 *  MCP app proxy (`/api/mcp/ui/call`, raw result) and an item's `sdk.mcp` all go
 *  through it rather than each carrying a copy: duplicating a GATE is the thing
 *  that eventually lets one copy drift into a softer door.
 *
 *  A stop is not a failure: when `opts.signal` aborts, this REJECTS with the
 *  signal's own reason (the SDK's RequestTimeout stand-in is replaced), after
 *  the SDK has told the server to cancel. Everything else resolves: a result
 *  (a tool that ran and failed included, `isError: true`), or a failure. */
export async function callServerToolRaw(
  server: string,
  tool: string,
  args: Record<string, unknown>,
  opts: McpCallOptions,
): Promise<McpRawOutcome> {
  const started = Date.now();
  const trace: CallTrace = {};
  const log = (outcome: "ok" | "tool-error" | "failed" | "refused" | "aborted", failure?: McpCallFailure) => {
    const data = {
      server,
      tool,
      agentId: opts.agentId,
      caller: opts.caller,
      ...(trace.transport ? { transport: trace.transport } : {}),
      ...(trace.pooled !== undefined ? { session: trace.pooled ? "pooled" : "per-call" } : {}),
      durationMs: Date.now() - started,
      outcome,
      ...(failure ? { failure } : {}),
    };
    const msg = `${opts.caller} called ${server}.${tool}: ${outcome}`;
    if (outcome === "failed" || outcome === "refused") logger().warn("mcp.gateway", msg, data);
    else logger().info("mcp.gateway", msg, data);
  };
  let out: McpRawOutcome;
  try {
    out = await callOnce(server, tool, args ?? {}, opts, trace);
  } catch (err) {
    if (opts.signal?.aborted && err === opts.signal.reason) log("aborted");
    throw err;
  }
  if (out.failure) log(REFUSALS.has(out.failure.kind) ? "refused" : "failed", out.failure);
  else log(out.result.isError ? "tool-error" : "ok");
  return out;
}

async function callOnce(server: string, tool: string, args: Record<string, unknown>, opts: McpCallOptions, trace: CallTrace): Promise<McpRawOutcome> {
  opts.signal?.throwIfAborted();
  const found = await serverFor(server, opts);
  if ("failure" in found) return failed(found.failure);
  const { cfg } = found;
  trace.transport = cfg.transport ?? "http";

  let session;
  try {
    session = await openSession(cfg);
  } catch (err) {
    return failed({ kind: "connect", server, cause: (err as Error).message });
  }
  trace.pooled = session.pooled;
  try {
    opts.signal?.throwIfAborted();
    let tools;
    try {
      tools = await session.tools();
    } catch (err) {
      return failed({ kind: "call", server, tool, cause: `listing the tools of MCP server "${server}" failed: ${(err as Error).message}` });
    }
    const toolDef = tools.find((t) => t.name === tool);
    if (!toolDef) return failed({ kind: "unknown-tool", server, tool });

    const validation = validateToolArguments(server, tool, toolDef.inputSchema, args);
    if (!validation.valid) return failed({ kind: "invalid-arguments", server, tool, detail: validation.error ?? "" });

    const adaptedArgs = applyAdapter(server, tool, args);
    const timeoutMs = opts.timeoutMs ?? MCP_CALL_TIMEOUT_MS;
    try {
      const res = await session.client.callTool({ name: tool, arguments: adaptedArgs }, undefined, mcpRequestOptions(opts));
      return { result: res as CallToolResult, toolMeta: toolDef._meta };
    } catch (err) {
      // A stop: the caller's own reason, not the SDK's stand-in for it.
      if (opts.signal?.aborted) throw opts.signal.reason;
      if (err instanceof McpError && err.code === ErrorCode.RequestTimeout) return failed({ kind: "timeout", server, tool, timeoutMs });
      // The connection closed under the call because the server's process
      // ended: say so, with how it ended (US3 AS-2).
      const exit = session.exit();
      if (err instanceof McpError && err.code === ErrorCode.ConnectionClosed && exit) {
        return failed({ kind: "server-exited", server, tool, code: exit.code, signal: exit.signal });
      }
      return failed({ kind: "call", server, tool, cause: (err as Error).message });
    }
  } finally {
    await session.release();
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
  opts: McpCallOptions,
): Promise<{ result?: string; attachments?: Attachment[]; mcpUi?: McpUiPayload; error?: string; failure?: McpCallFailure }> {
  const out = await callServerToolRaw(server, tool, args, opts);
  if (out.failure) return { error: out.error, failure: out.failure };
  const { result, toolMeta } = out;

  // Images travel OUT OF BAND of the model-facing string (see extractContent):
  // `result` never carries their bytes, so the caller must forward these or the
  // image is lost — which is the whole failure this split exists to prevent.
  const content = extractContent(result);
  const attachments = content.attachments.length ? { attachments: content.attachments } : {};

  const uiResource = declaredUiResource(toolMeta);
  const ui = uiResource ? { resource: { server, uri: uiResource } } : content.inlineUi;
  if (!ui || result.isError) return { result: content.text, ...attachments };
  return {
    result: content.text || "[MCP app returned.]",
    mcpUi: { ...ui, text: content.text, structured: result.structuredContent, tool },
    ...attachments,
  };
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
  who: McpCaller,
): Promise<{ html?: string; mimeType?: string; meta?: unknown; error?: string; failure?: McpCallFailure }> {
  const found = await serverFor(server, who);
  if ("failure" in found) return { error: describeMcpFailure(found.failure), failure: found.failure };
  const cfg = found.cfg;

  let session;
  try {
    session = await openSession(cfg);
  } catch (err) {
    return { error: (err as Error).message };
  }
  try {
    const res = await session.client.readResource({ uri }, { timeout: 60_000, resetTimeoutOnProgress: true });
    // A UI resource is a text document. A `blob` content item is a binary
    // resource and cannot be framed — say so rather than render an empty box.
    const item = res.contents?.find((c) => "text" in c && typeof c.text === "string");
    if (!item) return { error: `Resource '${uri}' on '${server}' returned no text content.` };
    return { html: (item as { text: string }).text, mimeType: item.mimeType, meta: item._meta };
  } catch (err) {
    return { error: (err as Error).message };
  } finally {
    await session.release();
  }
}
