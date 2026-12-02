import "server-only";
import { DISCOVERY_TOOLS, type ToolGateConfig } from "./tools";
import { listCapabilities } from "@/lib/agent/capabilities-registry";
import { readMetadataOverrides } from "@/lib/agent/tool-metadata-overrides";
import { getAgent } from "@/lib/agent/subagents/store";
import type { Agent } from "@/lib/agent/subagents/types";
import { logger } from "@/lib/logging";
import { itemToolScope } from "./item-tool-scope";

// Per-run tool gate (016 allowlist + 025 deferred + Settings description
// overrides), mirroring the old withToolGate options. Lives in its own module
// so both the registry and the discovery tools can use it without a cycle.
// Deferred is a purely per-agent decision (`agent.deferredTools`, edited in
// Settings → Agents → [agent] → Tools) — there is no registry-wide default.

// Never flagged as "unresolved" — the discovery tools (tools.ts's
// DISCOVERY_TOOLS) are not registry-gated, so an agent naming them explicitly
// (redundant but harmless) is not a real configuration error.

/** Tool ids in `ids` that do not resolve against the capability registry
 *  (025-agent-delegation-v2, FR-023) — never silently dropped, per the
 *  standing no-silent-failures policy. */
export function unresolvedToolIds(ids: string[] | undefined, registryIds: Set<string>): string[] {
  return (ids ?? []).filter((id) => !registryIds.has(id) && !DISCOVERY_TOOLS.has(id));
}

/** Build a gate directly from an already-in-hand Agent object — no `getAgent`
 *  lookup, so this also works for an ad-hoc (non-persisted) Agent, e.g. a
 *  workflow's ephemeral tool-step clone (`workflows/runner.ts`), which is
 *  never written to `data/agents/`. */
/** Where a run is: an item's tools are in its gate only for one of that
 *  item's own agents, in a conversation that item owns (062 ADR-7). No scope:
 *  no item's tools. */
export interface GateScope {
  conversationId: string;
}

export async function gateFromAgent(agent: Agent | undefined, scope?: GateScope): Promise<ToolGateConfig> {
  // No catch: overrides that cannot be read fail the run start with their
  // cause — an empty set silently showed every default description instead.
  const overrides = await readMetadataOverrides();
  // 039-service-tool-exposure: listCapabilities() (not the static CAPABILITIES
  // array) so dynamically-registered service tool ids are gated exactly like
  // built-ins — this call is already per-invocation, so it reflects the live
  // registry at call time.
  const registryIds = new Set(listCapabilities().map((c) => c.id));

  const unresolved = [...unresolvedToolIds(agent?.tools, registryIds), ...unresolvedToolIds(agent?.deferredTools, registryIds)];
  if (unresolved.length > 0) {
    logger().warn("assistant.agents", "agent references unresolved tool ids", {
      agentId: agent?.id,
      unresolvedIds: [...new Set(unresolved)],
    });
  }

  // 062 ADR-7: an item's tools are its own agents', in its own conversations.
  // Every other item's — and, without a scope, every item's — leave the gate
  // entirely: not allowed, not deferred, and not even registered, so an id an
  // agent names (a surface agent's toolNames) is refused like any unknown
  // server tool. Stripped AFTER the unresolved-id check above, so an item
  // agent's own tool ids are never reported as unresolved.
  const scopeItem = scope && agent ? await itemToolScope({ conversationId: scope.conversationId, agentId: agent.id }) : undefined;
  const foreign = new Set(listCapabilities().filter((c) => c.item !== undefined && c.item !== scopeItem).map((c) => c.id));
  const keep = (id: string) => !foreign.has(id);
  for (const id of foreign) registryIds.delete(id);

  // 057 FR-017: with discovery off nothing could reveal a deferred tool, so
  // every allowed tool is offered from the start.
  const discovery = agent?.discovery !== false;
  if (!discovery && agent?.deferredTools?.length) {
    logger().warn("assistant.agents", "agent defers tools but has discovery off: its deferred tools are offered from the start", {
      agentId: agent.id,
      deferredTools: agent.deferredTools,
    });
  }

  return {
    allow: new Set((agent?.tools ?? []).filter(keep)),
    deferred: new Set(discovery ? (agent?.deferredTools ?? []).filter(keep) : []),
    registryIds,
    descriptions: Object.fromEntries(Object.entries(overrides).map(([id, o]) => [id, o?.description])),
    ...(discovery ? {} : { discovery: false }),
  };
}

/** The gate of agent `agentId`. An unknown id is a gate of no tools; an agent
 *  store that cannot be read is an error, not "no agent". */
export async function gateFor(agentId: string, scope?: GateScope): Promise<ToolGateConfig> {
  return gateFromAgent(await getAgent(agentId), scope);
}
