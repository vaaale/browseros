import "server-only";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  allowedServers,
  callServerToolRaw,
  describeMcpFailure,
  listServerTools,
  serverSummary,
  type McpCallFailure,
  type McpCaller,
  type McpProgress,
} from "@/lib/mcp/gateway";
import { McpCallFailedError, McpCallRefusedError, type McpRefusalReason } from "@/lib/mcp/errors";
import { getAgentById, itemOfAgent } from "@/lib/agent/subagents/store";
import { itemAgentCopies } from "@/system/marketplace/install/bundledAssets";
import { ItemUseRefusedError } from "./refusal";
import type { PluginUse } from "./types";

// `sdk.mcp` — an item calls MCP tools as one of its OWN agents (062 FR-001,
// FR-003, C-1, C-5; design ADR-4, ADR-4a).
//
// A BINDING over the gateway's one call policy (`callServerToolRaw`) — never a
// second MCP client: the allow-list, the argument validation, the adapter, the
// stdio session and the log are the gateway's. What this adds is the item's
// side, checked per call before any request reaches a server:
//   1. the plugin declared `"uses": ["mcp"]` (C-4), else ItemUseRefusedError;
//   2. `as` is one of THIS item's agents — BOS's provenance record, by exact
//      id (itemOfAgent) — else McpCallRefusedError `not-its-agent`;
//   3. that agent HAS an MCP list (C-5): BOS reads "no list" as "every server"
//      for its own agents, but an item's agent reaches nothing until the user
//      allows it a server in Settings → Agents — `servers()` answers [], and
//      `listTools` / `callTool` refuse `no-servers-allowed`.
// Then the agent's own list decides which servers it reaches (C-1: no
// item-level grant). Errors are told apart by `err.name`: a CommonJS plugin
// cannot `instanceof` BOS's classes.

export type { McpProgress };
/** The raw result of an MCP tool call, as the server sent it. */
export type McpCallResult = CallToolResult;

/** How a plugin tells `sdk.mcp`'s failures apart — by `err.name`. A stop is
 *  the signal's own `AbortError`; a bad option a `TypeError`. */
export type McpErrorName = "ItemUseRefusedError" | "McpCallRefusedError" | "McpCallFailedError" | "AbortError" | "TypeError";

export interface ItemMcp {
  /** The servers agent `as` may reach — names and descriptions, never credentials. */
  servers(o: { as: string }): Promise<{ name: string; description?: string; transport: "http" | "sse" | "stdio" }[]>;
  /** One server's tools, as agent `as`. */
  listTools(server: string, o: { as: string }): Promise<{ name: string; description?: string; inputSchema?: unknown }[]>;
  /** Call a tool as agent `as`; the raw CallToolResult — a tool that ran and
   *  failed included (`isError: true`). `timeoutMs`: per request, reset on
   *  progress; default 280 s. */
  callTool(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    o: { as: string; signal?: AbortSignal; onProgress?: (p: McpProgress) => void; timeoutMs?: number },
  ): Promise<McpCallResult>;
}

const REFUSAL_REASONS: Partial<Record<McpCallFailure["kind"], McpRefusalReason>> = {
  "unknown-agent": "unknown-agent",
  "no-such-server": "no-such-server",
  "not-allowed": "not-allowed",
};

/** The gateway's failure, as the error a plugin can tell apart. */
function errorOf(failure: McpCallFailure, agentId: string): Error {
  const message = describeMcpFailure(failure);
  const reason = REFUSAL_REASONS[failure.kind];
  if (reason) return new McpCallRefusedError(message, { reason, agentId, ...("server" in failure ? { server: failure.server } : {}) });
  const f = failure as Exclude<McpCallFailure, { kind: "unknown-agent" | "no-such-server" | "not-allowed" }>;
  return new McpCallFailedError(message, { kind: f.kind, server: f.server, ...("tool" in f ? { tool: f.tool } : {}) });
}

const callerOf = (who: McpCaller): McpCaller => ({ agentId: who.agentId, caller: who.caller });

export function makeItemMcp(itemId: string, uses: readonly PluginUse[]): ItemMcp {
  const plugin = JSON.stringify(itemId);

  /** Checks 1–2 above; the gateway's caller, and whether the agent has an MCP
   *  list at all (check 3, which each method answers in its own way). */
  async function asAgent(as: unknown): Promise<McpCaller & { listed: boolean; name: string }> {
    if (!uses.includes("mcp")) {
      throw new ItemUseRefusedError(`plugin ${plugin} may not call MCP: its plugin/bos-plugin.json does not declare "uses": ["mcp"]`);
    }
    if (typeof as !== "string" || !as) throw new TypeError(`sdk.mcp: \`as\` must name one of the item's own agents, not ${JSON.stringify(as)}`);
    if ((await itemOfAgent(as)) !== itemId) {
      const own = (await itemAgentCopies(itemId, { edited: false })).map((c) => c.id).sort();
      throw new McpCallRefusedError(
        `plugin ${plugin} may not call MCP as ${JSON.stringify(as)}: it is not one of its agents (${own.length ? own.join(", ") : "it ships none"})`,
        { reason: "not-its-agent", agentId: as },
      );
    }
    const agent = await getAgentById(as);
    return { agentId: as, caller: `item:${itemId}`, listed: !!agent?.mcp?.length, name: agent?.name || as };
  }

  /** C-5: an item's agent with no MCP list reaches no server — named by its
   *  display name and id, with where the user allows one. */
  const noServers = (who: { agentId: string; name: string }) =>
    new McpCallRefusedError(
      `plugin ${plugin} may not call MCP as ${who.name} (${JSON.stringify(who.agentId)}): no MCP server is allowed for it — allow a server for it in Settings → Agents → ${who.name} → MCP`,
      { reason: "no-servers-allowed", agentId: who.agentId },
    );

  return {
    servers: async (o) => {
      const who = await asAgent(o?.as);
      if (!who.listed) return [];
      return (await allowedServers(callerOf(who))).map(serverSummary);
    },

    listTools: async (server, o) => {
      const who = await asAgent(o?.as);
      if (!who.listed) throw noServers(who);
      const res = await listServerTools(server, callerOf(who));
      if (res.failure) throw errorOf(res.failure, who.agentId);
      if (res.error !== undefined) throw new McpCallFailedError(res.error, { kind: "connect", server });
      return (res.tools ?? []).map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), inputSchema: t.schema }));
    },

    callTool: async (server, tool, args, o) => {
      const who = await asAgent(o?.as);
      if (!who.listed) throw noServers(who);
      const timeoutMs = o.timeoutMs;
      if (timeoutMs !== undefined && !(Number.isInteger(timeoutMs) && timeoutMs > 0)) {
        throw new TypeError(`sdk.mcp.callTool: timeoutMs must be a positive whole number of milliseconds, not ${JSON.stringify(timeoutMs)}`);
      }
      const out = await callServerToolRaw(server, tool, args ?? {}, {
        ...callerOf(who),
        ...(o.signal ? { signal: o.signal } : {}),
        ...(o.onProgress ? { onProgress: o.onProgress } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      if (out.failure) throw errorOf(out.failure, who.agentId);
      return out.result;
    },
  };
}
