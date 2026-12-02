import "server-only";
import type { AssistantTool, ToolContext } from "../../tools";
import { serverTool, parallel, schema, p } from "./util";
import { listDelegatableAgents, getAgent, createSubAgent, AgentExistsError } from "@/lib/agent/subagents/store";
import { agentOfRun } from "@/lib/agent/subagents/in-run-agents";
import { permitsBeyond, type PermissionLists } from "@/lib/agent/agent-permissions";
import type { Agent } from "@/lib/agent/subagents/types";
import { runManager } from "../../run-manager";
import { delegateToAgent, delegateToSurfaceAgent } from "./delegate-common";
import { missingPackForAgent } from "@/lib/specs/method/install";

// Delegation tools (ported from SubAgentActions.tsx): list/create agents and
// delegate a task. agent_delegate's branching (type: "claude" via runSubAgent,
// unaffected by 025-agent-delegation-v2 per FR-024(a); type: "local" — named
// or ephemeral — via the new inner-loop path; window-scoped surface agents,
// US-4) lives in delegate-common.ts, shared with dev_delegate
// (delegate-common.ts / dev-delegate.ts). The feature branch is resolved
// server-side from the conversation (never a model-visible parameter).
// Elicitations (dev_branch_request, agent_request_claude) stay frontend tools.

export function subAgentTools(): Record<string, AssistantTool> {
  return {
    agent_list: serverTool(
      "agent_list",
      "List available agents (id, name, type local|claude, description, scope) you can delegate to, including window-scoped surface agents from currently-open app windows.",
      schema(),
      async (_input, ctx) => {
        const run = runManager().get(ctx.runId);
        // 048 FR-001b — DELEGATABLE, not picker-visible. This tool's own
        // description says "agents you can delegate to": a delegate-only
        // agent IS one, and hiding it here means the model cannot know to
        // delegate to it. `visibility` scopes the HUMAN picker, not this.
        const persisted = (await listDelegatableAgents()).map((a) => ({
          id: a.id,
          type: a.type as string,
          description: a.description,
          scope: "persisted" as const,
        }));
        const surface = [...(run?.agents.values() ?? [])].map((a) => ({
          id: a.id,
          type: "local",
          description: a.description,
          scope: "surface" as const,
        }));
        return JSON.stringify([...persisted, ...surface]);
      },
    ),

    agent_create: serverTool(
      "agent_create",
      "Create a reusable sub-agent. type must be 'claude' for development/coding agents, otherwise 'local'. Persisted as markdown under data/agents. " +
        "It can be given only what you have: its tools, deferredTools, skills, mcp servers and methods must each be ones your own lists permit (with no `tools`, it gets yours). An id an agent already holds is refused — creating never replaces an agent.",
      schema(
        {
          name: p.str("Sub-agent name (its id is derived from it, and must be new)"),
          description: p.str("What it is good at"),
          type: p.str("'local' or 'claude'"),
          systemPrompt: p.str("Instructions defining the sub-agent"),
          subagentType: p.str("For 'claude' agents: the harness Agent subagent_type to use. Defaults to the agent id."),
          tools: p.strArr("Tool ids it may call — a subset of yours. Omitted: your tools."),
          deferredTools: p.strArr("Tool ids it may discover on demand — a subset of yours. Omitted: none."),
          skills: p.strArr("Skill ids — a subset of yours. Omitted: none."),
          mcp: p.strArr("MCP server names — a subset of yours. Omitted: none."),
          methods: p.strArr("Method ids — a subset of yours. Omitted: none."),
        },
        ["name", "description", "type", "systemPrompt"],
      ),
      async (input, ctx) => {
        // What an agent creates, it could delegate to: it may grant only what
        // its own lists permit, or agent_create is a way around its allow-list.
        const creator = await agentOfRun(ctx.agentId, ctx.runId);
        if (!creator) return `Error: agent_create: the calling agent "${ctx.agentId}" is unknown — an agent can only grant what its own lists permit.`;
        const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : undefined);
        const requested: Partial<PermissionLists> = {
          tools: list(input.tools) ?? creator.tools ?? [],
          deferredTools: list(input.deferredTools),
          skills: list(input.skills),
          mcp: list(input.mcp),
          methods: list(input.methods),
        };
        const beyond = permitsBeyond(creator, requested);
        const named = Object.entries(beyond).map(([field, ids]) => `${field}: ${ids.join(", ")}`);
        if (named.length) {
          return `Error: agent_create: an agent can grant only what its own lists permit, and ${creator.name} (${JSON.stringify(creator.id)}) does not have — ${named.join("; ")}. Leave those out, or ask the user to create the agent in Settings → Agents.`;
        }
        try {
          const sa = await createSubAgent({
            name: String(input.name ?? ""),
            description: String(input.description ?? ""),
            type: input.type === "claude" ? "claude" : "local",
            systemPrompt: String(input.systemPrompt ?? ""),
            subagentType: input.subagentType ? String(input.subagentType) : undefined,
            ...requested,
          });
          return `Created ${sa.type} sub-agent "${sa.name}" (${sa.id}).`;
        } catch (err) {
          if (err instanceof AgentExistsError) return `Error: agent_create: ${err.message}`;
          throw err;
        }
      },
    ),

    // Parallel-safe, and the highest-value case for it: several independent
    // sub-agents in one turn (fan out across files/sources/candidates) now
    // actually run at the same time instead of queueing. Verified per-call
    // state: delegateToAgent builds its own gate/systemPrompt/maxSteps,
    // runInnerLoop keeps its own messages/steps/toolCalls, and the parent
    // run's frontend-dispatch map is callId-keyed, so concurrent inner loops
    // cannot cross-talk. Sub-agents are still depth-guarded as before.
    agent_delegate: parallel(serverTool(
      "agent_delegate",
      "Delegate a task to a named or one-off (ephemeral) agent — or CONTINUE an earlier local delegation.\n\nCONTINUE — supply `continue` with the id a local delegation's result named (`continue: \"d-…\"`) and the follow-up as `task`: the SAME sub-agent answers, with its earlier turns as context (e.g. sending review findings back to the implementer that wrote the code). Do not also name `agent` or an ephemeral spec.\n\nNAMED — supply `agent` with an existing id/name (persisted or surface). Use find_agent to discover options.\n\nEPHEMERAL — supply all three of `ephemeralName` + `ephemeralType` + `ephemeralSystemPrompt` (all three are required; omitting any one fails). Choose the type:\n• `ephemeralType: 'local'` — for research, analysis, writing, or any non-BOS-development task. No feature branch needed.\n• `ephemeralType: 'claude'` — ONLY for BOS source-code development. Requires an active feature branch; call dev_branch_request first if none is set.",
      schema(
        {
          agent: p.str("Existing agent id/name — persisted or a currently-registered surface agent (optional if ephemeral)"),
          continue: p.str("The id an earlier LOCAL delegation's result named (`continue: \"d-…\"`): the same sub-agent continues, with its context. Use alone, with `task`."),
          task: p.str("The task to perform"),
          ephemeralName: p.str("One-off agent display name. MUST be combined with ephemeralType and ephemeralSystemPrompt — all three are required for ephemeral mode."),
          ephemeralType: p.str("'local' for research, analysis, writing, or any non-development task (no feature branch needed). 'claude' ONLY for BOS source-code development (requires an active feature branch; call dev_branch_request first if none is set)."),
          ephemeralSystemPrompt: p.str("REQUIRED when ephemeralName is set — the system instructions defining the agent's role and scope. Omitting this while providing ephemeralName will fail."),
          ephemeralSubagentType: p.str("For 'claude' ephemeral agents only: the Claude Code harness subagent_type (defaults to the agent name). Not applicable to 'local' agents."),
          contentOnly: p.bool(
            "Set true when the 'claude' agent should produce content or perform analysis without touching BOS source files (bypasses the feature branch requirement). Set false (default) when the agent needs full BOS source access for implementation.",
          ),
          specPath: p.str(
            "Only meaningful with contentOnly:true. A store-prefixed path (e.g. \"item-falling-blocks\" or \"item-falling-blocks/spec.md\") to a spec/plan/design/tasks already written in a spec store. A contentOnly run has no worktree, so nothing is otherwise readable there — set this instead of pasting the spec's content into `task`; BOS resolves it to a real path and tells the agent where to read it, so `task` can stay a short instruction.",
          ),
        },
        ["task"],
      ),
      async (input, ctx) => {
        const task = String(input.task ?? "");
        if (!task) return "Error: agent_delegate: task is required.";
        const contentOnly = input.contentOnly === true;
        const specPath = input.specPath ? String(input.specPath) : undefined;

        if (typeof input.continue === "string" && input.continue) {
          if (input.agent || input.ephemeralName) {
            return "Error: agent_delegate: `continue` names the delegation to continue — do not also name `agent` or an ephemeral spec.";
          }
          return continueDelegation(input.continue, task, ctx, contentOnly);
        }

        if (input.ephemeralName && !input.ephemeralSystemPrompt) {
          return "Error: agent_delegate: ephemeralSystemPrompt is required when ephemeralName is set — provide the agent's system instructions.";
        }

        if (input.ephemeralName && input.ephemeralSystemPrompt) {
          const name = String(input.ephemeralName);
          const def: Agent = {
            id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "ephemeral",
            name,
            description: "",
            type: input.ephemeralType === "claude" ? "claude" : "local",
            systemPrompt: String(input.ephemeralSystemPrompt),
            subagentType: input.ephemeralSubagentType ? String(input.ephemeralSubagentType) : undefined,
            ephemeral: true,
          };
          return delegateToAgent(def, true, task, ctx, contentOnly, "agent_delegate", specPath);
        }

        if (input.agent) {
          const idOrName = String(input.agent);
          // Resolution order (FR-022): the persisted roster ALWAYS wins over
          // a surface agent — a surface agent may never shadow a persisted one.
          const named = await getAgent(idOrName);
          if (named) return delegateToAgent(named, false, task, ctx, contentOnly, "agent_delegate", specPath);

          const run = runManager().get(ctx.runId);
          const surfaceAgent = run?.agents.get(idOrName.toLowerCase());
          if (surfaceAgent) return delegateToSurfaceAgent(surfaceAgent, task, ctx, "agent_delegate");
        }

        // 045 FR-016: if the id belongs to a method pack that is no longer
        // installed, say THAT. A bare "no matching agent found" sends the
        // reader looking for a typo in a name that was correct yesterday —
        // the agent did not disappear, its pack was uninstalled.
        if (input.agent) {
          const missing = await missingPackForAgent(String(input.agent));
          if (missing) {
            return `Error: agent_delegate: "${input.agent}" is provided by the method pack "${missing}", which is not installed. Reinstall that pack, or delegate to an agent from an installed one.`;
          }
        }

        return `Error: agent_delegate: no matching agent found${input.agent ? ` for "${input.agent}"` : ""} and no ephemeral spec provided. Supply either an existing \`agent\` id/name, or all three of \`ephemeralName\` + \`ephemeralType\` + \`ephemeralSystemPrompt\`.`;
      },
    )),
  };
}

/** Re-engage a stored local delegation (080): rebuild it through the path that
 *  launched it — its CURRENT gate, prompt and model — on its kept transcript. */
async function continueDelegation(id: string, task: string, ctx: ToolContext, contentOnly: boolean): Promise<string> {
  const { getDelegation, DelegationContinueError } = await import("../../delegations");
  let stored;
  try {
    stored = await getDelegation(ctx.conversationId, id);
  } catch (err) {
    if (err instanceof DelegationContinueError) return `Error: agent_delegate: ${err.message}`;
    throw err;
  }
  const who = stored.identity;
  if ("ephemeral" in who) return delegateToAgent(who.ephemeral, true, task, ctx, contentOnly, "agent_delegate", undefined, stored);
  if ("named" in who) {
    const named = await getAgent(who.named);
    if (!named) return `Error: agent_delegate: the agent "${who.named}" that ran delegation "${id}" no longer exists; launch a fresh delegation.`;
    return delegateToAgent(named, false, task, ctx, contentOnly, "agent_delegate", undefined, stored);
  }
  const run = runManager().get(ctx.runId);
  const surface = run?.agents.get(who.surface.toLowerCase());
  if (!surface) return `Error: agent_delegate: the surface agent "${who.surface}" that ran delegation "${id}" is no longer registered (its window closed); launch a fresh delegation.`;
  return delegateToSurfaceAgent(surface, task, ctx, "agent_delegate", stored);
}
