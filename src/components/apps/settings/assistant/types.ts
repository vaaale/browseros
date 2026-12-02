// Shape of an agent as returned by GET /api/assistant/agent — the AGENT.md
// frontmatter plus its system prompt body (needed by the details pane).
export interface AgentMeta {
  id: string;
  name: string;
  description: string;
  type: string;
  tools: string[];
  skills: string[];
  mcp: string[];
  /** Spec methods the agent has in every run (073). */
  methods: string[];
  /** Tool ids this agent hides from its initial context. The sole source of
   *  deferred-ness — there is no registry-wide default. */
  deferredTools: string[];
  systemPrompt: string;
  /** Whether the shared default prompt is prepended to this agent's personality.
   *  Defaults to true server-side when the AGENT.md doesn't set it explicitly. */
  useDefaultPrompt: boolean;
  /** Where it may appear (057): the picker, delegations only, or only its
   *  item's own conversations. */
  visibility: "picker" | "delegate-only" | "item";
  /** false: find_tools and find_agent are not offered or named (057 FR-017). */
  discovery: boolean;
  /** The item it was copied from, and whether that item is still installed. */
  item?: { id: string; name: string; installed: boolean };
  /** An item's copy the user changed — kept when its item was uninstalled. */
  edited?: boolean;
  /** The method pack that contributed it; an edit is saved as the pack's
   *  customisation (Q-11). */
  packId?: string;
  /** An item's copy: the lists the item ships, beside the effective ones
   *  above — what "Yours" is drawn against (068 FR-003). */
  itemDefaults?: { tools: string[]; skills: string[]; mcp: string[]; deferredTools: string[]; methods: string[] };
  /** An item's copy whose permission overlay cannot be read: why (068 ADR-3). */
  permissionsError?: string;
}

// One skill entry in the catalog returned alongside `agents` by GET
// /api/assistant/agent. The description powers the Skills-Grid card body; the
// UI shows "No description available" when it's empty.
export interface CatalogSkill {
  id: string;
  name: string;
  description: string;
  /** The installed item that brings it (073): shown, and allowed, as part of
   *  that item's group (`item:<id>`). */
  sourceItemId?: string;
  itemName?: string;
}

// One spec method an agent may be given outright (073).
export interface CatalogMethod {
  id: string;
  label: string;
  version: string;
  builtin: boolean;
}

// One MCP server entry in the catalog. `endpoint` is a display-only fallback
// derived server-side (http URL or stdio command line) when no description
// exists.
export interface CatalogMcp {
  name: string;
  description: string;
  endpoint: string;
}

// One capability entry — mirrors src/lib/agent/capabilities-registry.ts so the
// client renders the ToolAccordions without importing server-only code.
export interface CatalogTool {
  id: string;
  group: string;
  description: string;
  context: "action" | "tool" | "both";
  /** The item whose plugin registered it (062): offered on that item's own
   *  agents only. */
  item?: string;
}

export interface Catalog {
  tools: CatalogTool[];
  skills: CatalogSkill[];
  mcp: CatalogMcp[];
  methods: CatalogMethod[];
}

// The subset of capability arrays this UI writes back to the agent. Undefined
// classes are preserved on the server (setAgentCapabilities semantics).
export interface CapabilitiesPatch {
  tools?: string[];
  skills?: string[];
  mcp?: string[];
  deferredTools?: string[];
  methods?: string[];
}

// The default agent slot the main assistant adopts as its personality. It is
// protected server-side (deleteSubAgent throws) — mirrored here so the client
// can hide the delete affordance without a round-trip.
export const PROTECTED_AGENT_ID = "assistant";
