import type { RunToolPolicy } from "./tool-policy";

// The assistant tool contract (framework-free). ONE registry describes every
// tool; `execution` decides where it runs:
//   - "server": executed inline by the agent loop via `execute` (kernel-style
//     guarantees: caught, timed out, in-band `Error: …` strings).
//   - "frontend": declared here (or contributed per-run by a surface via
//     `surfaceTools`), dispatched to an attached browser which executes the
//     bound handler through the client tool kernel and posts the result back.
// Tool gating (016 allowlist + 025 deferred (per-agent, see gate.ts) +
// description overrides) is applied by the loop from this shape — see
// agent-loop.ts.

export interface ToolDeclaration {
  name: string;
  description: string;
  /** JSON Schema for the tool input. */
  parameters: Record<string, unknown>;
}

export interface ToolContext {
  signal: AbortSignal;
  conversationId: string;
  agentId: string;
  /** Streaming progress (nested sub-agent/workflow events). Each call also
   *  resets the tool's idle timeout — long but chatty work is never cut off. */
  onEvent: (event: unknown) => void;
  /** Trigger an inline frontend-tool elicitation and await its result string.
   *  Use this when a server tool needs user input before it can proceed (e.g.
   *  branch selection). The elicitation card renders in the chat; on submit the
   *  tool resumes with the result. Also re-arms the tool's idle timeout so a
   *  user who takes time to respond does not trigger a spurious timeout. */
  elicit: (toolName: string, args: Record<string, unknown>) => Promise<string>;
  /** Nested-delegation depth (025-agent-delegation-v2). 0 for the primary/
   *  top-level run; incremented by one for each inner-loop delegation. Used
   *  by agent_delegate/dev_delegate to enforce MAX_DELEGATE_DEPTH uniformly
   *  across named/ephemeral/surface delegation. */
  delegationDepth?: number;
  /** The owning run's id (025-agent-delegation-v2) — lets a server tool (e.g.
   *  agent_delegate) look up the actual `Run` via `runManager().get(runId)` to
   *  reuse its `tools`/`toolTimeoutMs`/`awaitFrontendResult` for an inner loop. */
  runId: string;
  /** The limits the run's CALLER set (`RunToolPolicy`), when it set any —
   *  enforced by the loop that runs this tool and handed to every delegation
   *  this tool starts, which enforces it again. */
  toolPolicy?: RunToolPolicy;
}

/** A server tool's result, when it needs to hand the model something beyond
 *  plain text — e.g. an image the tool just read/generated, so the model
 *  actually SEES it (a vision content block) rather than being told about it
 *  in prose. Most tools just return a string; this is the escape hatch for
 *  the few that need to attach visual content to their own result. */
export interface ToolExecuteResult {
  text: string;
  attachments?: import("./messages").Attachment[];
  mcpUi?: import("@/lib/mcp/ui").McpUiPayload;
}

export interface AssistantTool extends ToolDeclaration {
  execution: "server" | "frontend";
  /** Server tools only. Must return the string handed to the model, or a
   *  ToolExecuteResult when the result needs attachments (e.g. an image). */
  execute?: (input: Record<string, unknown>, ctx: ToolContext) => Promise<string | ToolExecuteResult>;
  /** Opt in to running concurrently with ADJACENT parallel-safe calls in the
   *  same turn (agent-loop.ts). Default false = strictly sequential, which is
   *  what every tool did before this existed.
   *
   *  Only set this when the tool is safe to run alongside a copy of itself and
   *  alongside its neighbours — in practice: no shared mutable state, no
   *  write to a path another call might touch, no single-slot external
   *  resource. Read-only lookups and fan-out delegations qualify; writes,
   *  and anything that lazily creates a shared singleton (e.g. the
   *  run_command sandbox container), do not. */
  parallelSafe?: boolean;
  /** Server tools only. The tool STOPS when its `ctx.signal` aborts: once the
   *  loop's idle timeout fires and aborts it, nothing of the call goes on. It
   *  decides what the model is told on that timeout (agent-loop.ts
   *  `timedOutResult`): a tool that declares it was stopped and is not to be
   *  retried automatically; any other may still be running, so the model is
   *  told to check before it retries.
   *
   *  A claim about the tool's own code — only set it when the handler really
   *  ends on abort. An item's in-process tool carries it by its contract (062
   *  FR-007), and the tool bridge reports a handler that settles after its stop
   *  as the item's failure (A-9). A service's tool does not: the abort cancels
   *  BOS's IPC waiter, but the worker is never told to stop. */
  stopsOnAbort?: boolean;
}

/** Per-run gate configuration: which tools a run's agent is offered. Built by
 *  src/lib/assistant/gate.ts (gateFromAgent) and the derived delegation gates. */
export interface ToolGateConfig {
  /** Agent allowlist (016). Empty ⇒ zero registry tools. */
  allow: Set<string>;
  /** Deferred set (025) — purely per-agent (`agent.deferredTools`); there is no
   *  registry-wide default. */
  deferred: Set<string>;
  /** Capability-registry ids — non-registry tools (surface tools, elicitations)
   *  always pass the allowlist, like today's gate. */
  registryIds: Set<string>;
  /** Description overrides (Settings → Tools). */
  descriptions: Record<string, string | undefined>;
  /** `false`: the discovery pair is neither offered nor named in the prompt
   *  (057 FR-017). OPTIONAL and read as `!== false` — absent means on: tsc does
   *  not cover tests or unreachable modules, so a gate literal built without it
   *  must not silently switch discovery off (S3). */
  discovery?: boolean;
}

/** The discovery pair: offered to every agent whatever its allowlist — unless
 *  its gate turns discovery off (057 FR-017). */
export const DISCOVERY_TOOLS: ReadonlySet<string> = new Set(["find_tools", "find_agent"]);

/**
 * Is tool `name` offered to the model under `gate`? THE rule — `visibleTools`
 * (what the model is shown) and the agent loop's execution check (what it may
 * run, Q-3) both call this, so they cannot disagree.
 *
 * DENY BY DEFAULT for server tools. A server tool is offered only if the
 * agent's allowlist grants it — which requires a capabilities-registry entry.
 * The old rule let anything NOT in the registry through, meant for consent,
 * elicitation and UI tools; but 18 real server tools had no entry (git_push,
 * git_merge, skill_patch, emit_event, …), so every agent held them, granted
 * by no allowlist: the least-privilege okf-ingest agent's first call was
 * skill_patch, and Build Studio pushed with git_push. An unregistered
 * NON-server tool (consent, elicitation, a client action) still passes.
 */
export function isToolOffered(
  name: string,
  execution: AssistantTool["execution"] | undefined,
  gate: Pick<ToolGateConfig, "allow" | "deferred" | "registryIds" | "discovery">,
  revealed: Set<string>,
): boolean {
  if (DISCOVERY_TOOLS.has(name)) return gate.discovery !== false;
  if (!gate.registryIds.has(name)) return execution !== "server";
  if (!gate.allow.has(name)) return false;
  if (gate.deferred.has(name) && !revealed.has(name)) return false;
  return true;
}

/** The tools visible to the model on this step: allowlist + deferred-until-
 *  revealed + description overrides. Pure — called per step so tools revealed
 *  by the previous step become callable on the next. */
export function visibleTools(
  tools: Record<string, AssistantTool>,
  gate: ToolGateConfig,
  revealed: Set<string>,
): ToolDeclaration[] {
  const out: ToolDeclaration[] = [];
  for (const [name, t] of Object.entries(tools)) {
    if (!isToolOffered(name, t.execution, gate, revealed)) continue;
    out.push({
      name,
      description: gate.descriptions[name] ?? t.description,
      parameters: t.parameters,
    });
  }
  return out;
}
