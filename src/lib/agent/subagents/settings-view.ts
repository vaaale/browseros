import "server-only";
import {
  agentRootCollisions,
  itemView,
  listAllAgents,
  listSubAgents,
  saveAgentChange,
  shadowedPackAgentReport,
  type AgentContentChange,
} from "./store";
import { composeInstructions } from "@/lib/agent/instructions";
import { listSkills } from "@/lib/agent/skills/store";
import { listMcpServers } from "@/lib/mcp/store";
import { listCapabilities } from "@/lib/agent/capabilities-registry";
import { PERMISSION_FIELDS, type PermissionLists } from "@/lib/agent/agent-permissions";
import type { Agent } from "./types";
import type { AgentListing } from "./store";

// Settings → Agents' side of `/api/assistant/agent` (068 A-5): what the agents
// list says about each agent, the catalog the pickers offer, and what a PATCH
// may change. Moved out of the route, which is now a delegate: validation and
// dispatch here, testable without a NextRequest.

// The catalog of capabilities the Settings UI offers per agent. `tools` is the
// unified capability registry (016): one allowlist governs an agent in both
// contexts — server tools and main-chat actions, both gated server-side by the
// run's tool gate (src/lib/assistant/gate.ts). Each item is { id, group,
// description, context }.
async function buildCatalog() {
  const [skills, mcp] = await Promise.all([listSkills(), listMcpServers()]);
  // 073: a library skill an installed item brings is shown — and allowed — as
  // part of that item's group, so the catalog says which item, by name.
  const itemNames = new Map<string, string>();
  for (const id of new Set(skills.map((s) => s.sourceItemId).filter((x): x is string => !!x))) {
    itemNames.set(id, (await itemView(id)).name);
  }
  const { listMethods } = await import("@/lib/specs/method/registry");
  const { listUserWorkflowIds } = await import("@/lib/specs/method/user-workflows");
  const forks = new Set(await listUserWorkflowIds());
  return {
    // listCapabilities() (039-service-tool-exposure) so a running marketplace
    // service's declared tools appear in the picker alongside built-ins.
    tools: listCapabilities(),
    skills: skills.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description ?? "",
      ...(s.sourceItemId ? { sourceItemId: s.sourceItemId, itemName: itemNames.get(s.sourceItemId) } : {}),
    })),
    // 073: the methods an agent may be given outright — the installed packs,
    // not the forks of them (a fork is a workflow of its method).
    methods: listMethods()
      .filter((m) => !forks.has(m.id))
      .map((m) => ({ id: m.id, label: m.label, version: m.version ?? "", builtin: m.builtin === true })),
    mcp: mcp.map((m) => ({
      name: m.name,
      description: m.description ?? "",
      endpoint: m.endpoint || [m.command, ...(m.args ?? [])].filter(Boolean).join(" "),
    })),
  };
}

/** One agent as the list sends it. A HAND-WRITTEN field whitelist: anything
 *  not named here is not sent (045 FR-002 — the same trap as readManifest). */
function agentView(a: Agent | AgentListing) {
  return {
    id: a.id,
    name: a.name,
    description: a.description,
    type: a.type,
    // The EFFECTIVE lists — for an item's copy, its defaults with the user's
    // overlay applied (068 FR-003).
    tools: a.tools ?? [],
    skills: a.skills ?? [],
    mcp: a.mcp ?? [],
    methods: a.methods ?? [],
    deferredTools: a.deferredTools ?? [],
    systemPrompt: a.systemPrompt ?? "",
    useDefaultPrompt: a.useDefaultPrompt ?? true,
    sourceRoot: a.sourceRoot,
    packId: a.packId,
    visibility: a.visibility ?? "picker",
    discovery: a.discovery !== false,
    ...("item" in a && a.item ? { item: a.item } : {}),
    ...("edited" in a && a.edited ? { edited: true } : {}),
    // 068: what the item ships, beside the effective lists, so Settings can
    // mark "Yours"; and an overlay that could not be read.
    ...("itemDefaults" in a && a.itemDefaults ? { itemDefaults: a.itemDefaults } : {}),
    ...("permissionsError" in a && a.permissionsError ? { permissionsError: a.permissionsError } : {}),
  };
}

/** GET /api/assistant/agent. `all` (Settings → Agents, 057 FR-016a): every
 *  agent, for what it is; otherwise the picker's agents. `agentId` composes
 *  that agent's instructions (for debugging/preview). */
export async function agentsView(opts: { all: boolean; agentId?: string }) {
  const [agents, composed, catalog] = await Promise.all([
    opts.all ? listAllAgents() : listSubAgents(),
    opts.agentId ? composeInstructions(opts.agentId) : Promise.resolve(undefined),
    buildCatalog(),
  ]);
  return {
    agents: agents.map(agentView),
    composed,
    catalog,
    // Ids offered by more than one installed pack (FR-001a). Reported, never
    // resolved silently by precedence.
    agentCollisions: await agentRootCollisions(),
    // 046 FR-010: a pack's agent hidden by a local copy.
    shadowedPackAgents: await shadowedPackAgentReport(),
  };
}

/** A PATCH, validated: the agent and what to change of it. */
export interface AgentPatch {
  agentId: string;
  content: AgentContentChange;
  permissions: Partial<PermissionLists>;
}

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** The PATCH body as a change, or the caller's mistake by name. A value that
 *  is present must be what the field takes — never dropped silently. */
export function parseAgentPatch(raw: unknown): { ok: true; patch: AgentPatch } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "the body must be a JSON object" };
  const body = raw as Record<string, unknown>;
  // Editing an agent always targets an explicit agent id. No implicit "active agent".
  if (typeof body.agentId !== "string" || !body.agentId) return { ok: false, error: "agentId is required" };
  const content: AgentContentChange = {};
  if (body.body !== undefined) {
    if (typeof body.body !== "string") return { ok: false, error: "body (the agent's prompt) must be a string" };
    content.systemPrompt = body.body;
  }
  if (body.useDefaultPrompt !== undefined) {
    if (typeof body.useDefaultPrompt !== "boolean") return { ok: false, error: "useDefaultPrompt must be true or false" };
    content.useDefaultPrompt = body.useDefaultPrompt;
  }
  const permissions: Partial<PermissionLists> = {};
  for (const field of PERMISSION_FIELDS) {
    if (!(field in body)) continue;
    const value = body[field];
    if (!isStringList(value)) return { ok: false, error: `${field} must be a list of strings, not ${JSON.stringify(value)}` };
    permissions[field] = value;
  }
  return { ok: true, patch: { agentId: body.agentId, content, permissions } };
}

/** Apply a validated PATCH through the one writer, in one save. Undefined: no
 *  such agent. A failure to save propagates — it is BOS's, not the caller's. */
export async function applyAgentPatch(patch: AgentPatch): Promise<Agent | undefined> {
  return saveAgentChange(patch.agentId, { content: patch.content, permissions: patch.permissions });
}
