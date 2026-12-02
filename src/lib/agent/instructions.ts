import "server-only";
import { getAgent, getDefaultPromptAgent } from "./subagents/store";
import { listSkills } from "./skills/store";
import type { Skill } from "./skills/store";
import { memorySnapshotForAgent } from "./memory/agent-memory";
import { listMcpServers } from "@/lib/mcp/store";
import { listPermits } from "./agent-permissions";
import type { McpServerConfig } from "@/lib/mcp/types";
import { listCapabilities } from "./capabilities-registry";
import { getEffectiveGroups } from "./tool-group-overrides";
import { voiceCuesBlock } from "@/lib/voice/cue-instructions";
import type { ConversationVoice } from "@/lib/voice/types";
import type { AssistantTool, ToolGateConfig } from "@/lib/assistant/tools";

function mcpDescription(s: McpServerConfig): string {
  return s.description?.trim() || `${s.transport ?? "http"} MCP server`;
}

// Skills/MCP index-block builders (025-agent-delegation-v2), factored out of
// composeInstructions so an ephemeral agent's prompt builder can reuse the
// EXACT same block text against its own inherited allowlist, instead of
// duplicating the templates. Both read the list with the one allow-list rule
// (072, `agent-permissions.ts`): it permits exactly what it names, and an
// absent or empty list permits nothing.

/** The "## Skills" block for the library skills `allowedSkills` names — by id,
 *  or as `item:<id>` for every skill an installed item brings (073 FR-011) —
 *  or "" if it names none. A method's skills are never here: they reach a run
 *  as the methods block (`run-skills.ts`). */
export function buildSkillsIndexBlock(allowedSkills: string[] | undefined, skills: Skill[]): string {
  const allowed = skills.filter((s) => listPermits(allowedSkills, s.id, ...(s.sourceItemId ? [`item:${s.sourceItemId}`] : [])));
  if (allowed.length === 0) return "";
  const index = allowed
    .map((s) => `- ${s.name}: ${s.description}${s.whenToUse ? ` (use when: ${s.whenToUse})` : ""}`)
    .join("\n");
  return `\n\n## Skills\nYou have a skill library. When a skill is relevant, call skill_load to read its full instructions, then follow them. A skill's instructions may point to bundled files — open referenced docs and scripts with skill_read_file. To RUN a skill's scripts, call run_command with skill=<the skill id>: its files are staged into the working directory, so the relative commands in its SKILL.md (e.g. \`python scripts/office/unpack.py\`) work as-written.\n${index}`;
}

/** The "## MCP servers" block for the servers `allowedMcp` names (by name or
 *  endpoint), or "" if it names none (072). */
export function buildMcpIndexBlock(
  allowedMcp: string[] | undefined,
  mcpServers: McpServerConfig[],
  opts: { discovery?: boolean } = {},
): string {
  const allowed = mcpServers.filter((s) => listPermits(allowedMcp, s.name, s.endpoint ?? ""));
  if (allowed.length === 0) return "";
  const index = allowed.map((s) => `- ${s.name}: ${mcpDescription(s)}`).join("\n");
  // With discovery off (057 FR-017) the prompt never names find_tools.
  const notFound = opts.discovery === false ? "" : ", and find_tools does not reach them";
  return `\n\n## MCP servers\nExternal tools are available through MCP servers — their tools are NOT listed as direct functions${notFound}. To use one: call mcp_tool_search to find the right tool, mcp_tool_schema to inspect its input schema, then mcp_tool_call with arguments matching that schema. You can also call mcp_server_tools for a full server listing.\n${index}`;
}

/**
 * The "## Tool groups" block (041-tool-groups) — the third index block,
 * deliberately the same shape as Skills / MCP servers: an
 * index plus how to expand it.
 *
 * Why it exists at all: the provider's native tool field is a FLAT list with no
 * group metadata in either the Anthropic or the OpenAI wire format, so grouping
 * can only be expressed prompt-side. And a deferred tool is invisible by
 * design, so without an index the agent has to already suspect a capability
 * exists before it can search for it.
 *
 * Derived from the run's GATE, not from an agent record, so named, ephemeral
 * and surface-delegated agents each get a block matching what they can actually
 * call (FR-010). Static for the run — it must not encode which tools have
 * already been revealed (FR-011), or every step would invalidate the cached
 * system block.
 */
export async function buildToolGroupsBlock(
  gate: ToolGateConfig,
  tools: Record<string, AssistantTool>,
): Promise<string> {
  const caps = listCapabilities();
  const byId = new Map(caps.map((c) => [c.id, c]));

  // Only ids that are granted AND resolve against the live registry AND have a
  // real tool behind them. Non-registry tools (find_tools/find_agent, consent
  // and elicitation, window-scoped surface Tier-2 tools) are excluded BY
  // CONSTRUCTION here: they have no Capability, therefore no group. Never
  // synthesize a bucket for them — there is no fallback group (FR-005/FR-041).
  const granted = [...gate.allow]
    .map((id) => byId.get(id))
    .filter((c): c is NonNullable<typeof c> => c !== undefined && tools[c.id] !== undefined);
  if (granted.length === 0) return "";

  const groups = await getEffectiveGroups();
  const membership = new Map<string, { visible: string[]; hidden: number }>();
  for (const cap of granted) {
    const entry = membership.get(cap.group) ?? { visible: [], hidden: 0 };
    if (gate.deferred.has(cap.id)) entry.hidden += 1;
    else entry.visible.push(cap.id);
    membership.set(cap.group, entry);
  }

  // Group order comes from the group table (built-ins in canonical order, then
  // dynamic groups by id), not from capability order (FR-012) — so a service
  // restarting doesn't reshuffle the cacheable prefix of the prompt.
  const lines: string[] = [];
  let anyHidden = false;
  for (const group of groups) {
    const entry = membership.get(group.id);
    if (!entry) continue; // a group with nothing granted is not the agent's (FR-007)
    lines.push(`${group.name.toUpperCase()} — ${group.description}`);
    // Visible tools are NAMED; hidden tools are only COUNTED (FR-015). Naming
    // the hidden ones would defeat deferral; counting them does not.
    if (entry.visible.length > 0) lines.push(`  ${entry.visible.join(", ")}`);
    if (entry.hidden > 0) {
      anyHidden = true;
      lines.push(
        `  ${entry.hidden} more available here — call find_tools(group: "${group.id}") to see ${entry.hidden === 1 ? "it" : "them"}`,
      );
    }
    lines.push("");
  }
  if (lines.length === 0) return "";

  // With discovery off (057 FR-017) nothing is deferred and find_tools is not
  // offered, so the block names it nowhere.
  const discovery = gate.discovery !== false;
  const preamble = [
    "These are the tool families available to you. Tools listed by name are already callable.",
    anyHidden
      ? 'Where a group says "more available here", those tools exist but are hidden to keep this list short — call find_tools to bring them into your toolset for the rest of the conversation.'
      : "",
    discovery
      ? "Use find_tools whenever no visible tool fits, or when the task suggests a specialized tool should exist. It searches by natural language (`query`) or returns a whole group (`group`)."
      : "",
    discovery ? "find_tools does NOT reach MCP server tools — those live behind mcp_tool_search / mcp_tool_schema / mcp_tool_call." : "",
  ]
    .filter(Boolean)
    .join(" ");

  return `\n\n## Tool groups\n${preamble}\n\n${lines.join("\n").trimEnd()}`;
}

/** What composeInstructions needs to build the tool-group block: the run's
 *  effective gate and the tool map it was gated against. */
export interface ToolGroupsContext {
  gate: ToolGateConfig;
  tools: Record<string, AssistantTool>;
}

/** The date/time line that opens every system prompt.
 *
 *  ROUNDED TO THE HOUR ON PURPOSE — do not restore second (or minute)
 *  resolution here. This string sits at character 0 of the system prompt, which
 *  is position 0 of the entire prompt, and every prompt-caching scheme matches
 *  a prefix from token 0: llama.cpp's longest-common-prefix, OpenAI's automatic
 *  caching, Anthropic's `cache_control` breakpoint. At second resolution every
 *  run began a prefix nothing had seen before, so the cache hit rate was zero.
 *  Measured against the production llama.cpp server, 2,470-token prompt:
 *
 *    identical prompt       prompt_n=   4   cached_tokens=2466    378 ms
 *    timestamp +1 second    prompt_n=2470   cached_tokens=   0   2173 ms
 *
 *  Rounding keeps the prefix byte-identical for a whole session. Moving the
 *  block to the END of the system prompt is NOT an alternative: the system
 *  prompt is the first element of the array, so a divergence in its last line
 *  still invalidates every conversation message that follows it.
 *
 *  `now` is a test seam; production callers pass nothing. */
export function currentDateTimeBlock(now: Date = new Date()): string {
  const hour = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()));
  const stamp = hour.toISOString().replace("T", " ").replace(/:\d{2}\.\d+Z$/, " UTC");
  return `Current date/time: ${stamp} (rounded to the hour)`;
}

// Composes the assistant's system instructions: an optional shared default
// prompt (edited in Settings → Agents → Default Agent, opt-in per-agent via
// useDefaultPrompt), the agent's personality, the curated memory snapshot
// (frozen for the session), then a skills index (full skill bodies loaded on
// demand via skill_load). The skills index lists exactly the skills the agent's
// list names (072: none when it names none).
//
// `agentId` is REQUIRED and must resolve to a real agent — there is no global
// "active agent" to fall back to. A missing/unknown id is a bug (a request that
// didn't carry the conversation's agent), so we throw rather than silently
// composing the wrong personality.
/** BOS's own system prompt, as its NAMED PARTS (060 FR-003).
 *
 *  The parts were always separate — `buildSkillsIndexBlock`,
 *  `buildMcpIndexBlock`, `buildToolGroupsBlock` are each
 *  their own function. What was missing is a way to hand them to someone else,
 *  which is what a system-prompt provider needs: a character's prompt cannot BE
 *  the prompt while BOS's blocks are welded in front of it.
 *
 *  Empty string, never absent, for a block that does not apply — so a provider
 *  can place every one of them without checking which exist.
 *
 *  `voiceCues` is the active voice engine's cue instructions (061 FR-012) —
 *  filled only for a run whose replies may be SPOKEN (a chat, voice output on),
 *  so an item composing its own prompt places them like any other block. The
 *  voice-mode hook keeps only the Assistant's own voice guidance. */
export const INSTRUCTION_BLOCK_NAMES = [
  "dateTime",
  "defaultPrompt",
  "agentPrompt",
  "memory",
  "skills",
  "methods",
  "mcp",
  "toolGroups",
  "voiceCues",
] as const;

/** Derived from the list, not declared beside it: a block that exists in one
 *  and not the other is the drift this is here to prevent. */
export type InstructionBlocks = Record<(typeof INSTRUCTION_BLOCK_NAMES)[number], string>;

/** `spoken`: this run's replies may be read aloud — only then does it carry
 *  the engine's cue instructions. A delegation's or a job's never are.
 *  `voice`: the conversation's (066) — its engine's cues, not the global
 *  engine's. */
export async function composeInstructionBlocks(
  agentId: string,
  run?: ToolGroupsContext,
  /** `conversationId`: the run's conversation — where its WORK CONTEXT, and
   *  with it the method that governs the work, is read from (073). */
  opts: { spoken?: boolean; voice?: ConversationVoice | null; conversationId?: string } = {},
): Promise<InstructionBlocks> {
  const id = (agentId ?? "").trim();
  if (!id) throw new Error("composeInstructionBlocks requires an agentId (no active-agent fallback).");
  const { selectRunSkills, buildMethodsBlock } = await import("./skills/run-skills");
  const [agent, defaultAgent, skills, memory, mcpServers, voiceCues, methods] = await Promise.all([
    getAgent(id),
    getDefaultPromptAgent(),
    listSkills(),
    memorySnapshotForAgent(id),
    listMcpServers(),
    opts.spoken ? voiceCuesBlock(opts.voice) : Promise.resolve(""),
    selectRunSkills({ agentId: id, conversationId: opts.conversationId }),
  ]);
  const includeDefault = agent?.useDefaultPrompt ?? true;
  const discovery = run ? run.gate.discovery !== false : agent?.discovery !== false;
  return {
    dateTime: currentDateTimeBlock(),
    defaultPrompt: includeDefault ? (defaultAgent?.systemPrompt?.trim() || "") : "",
    agentPrompt: agent?.systemPrompt?.trim() || "",
    memory: memory || "",
    skills: buildSkillsIndexBlock(agent?.skills, skills),
    methods: buildMethodsBlock(methods),
    mcp: buildMcpIndexBlock(agent?.mcp, mcpServers, { discovery }),
    toolGroups: run ? await buildToolGroupsBlock(run.gate, run.tools) : "",
    voiceCues,
  };
}

/** BOS's own composition of those blocks — the DEFAULT IMPLEMENTATION of what a
 *  system-prompt provider replaces, not a special case beside it.
 *
 *  Byte-identical to the composition that stood before 060; the index blocks
 *  carry their own leading blank line, which is why they concatenate with no
 *  separator here. */
export function joinBlocks(b: InstructionBlocks): string {
  let out = b.dateTime + "\n\n";
  out += b.defaultPrompt
    ? b.agentPrompt
      ? `${b.defaultPrompt}\n\n## Personality\n${b.agentPrompt}`
      : b.defaultPrompt
    : b.agentPrompt;
  if (b.memory) out += `\n\n${b.memory}`;
  out += b.skills;
  out += b.methods;
  out += b.mcp;
  out += b.toolGroups;
  if (b.voiceCues) out += `\n\n${b.voiceCues}`;
  return out;
}

export async function composeInstructions(agentId: string, run?: ToolGroupsContext, opts: { conversationId?: string } = {}): Promise<string> {
  return joinBlocks(await composeInstructionBlocks(agentId, run, opts));
}

/** A prompt that was never composed from blocks, said in blocks (060 FR-003).
 *
 *  An EPHEMERAL delegation carries a literal `systemPrompt` — there is no
 *  agent on disk, no memory, no skills index. A provider must still be handed
 *  blocks (one shape, never two), and this is the truthful reading of that
 *  prompt: it is entirely the agent's own, and every other block is genuinely
 *  empty.
 *
 *  Deliberately NOT round-trippable through `joinBlocks`, which would add the
 *  date-time separator a literal prompt never had. The loop keeps the literal
 *  for its own default and uses these blocks only to inform a provider. */
export function literalBlocks(systemPrompt: string): InstructionBlocks {
  return {
    dateTime: "",
    defaultPrompt: "",
    agentPrompt: systemPrompt,
    memory: "",
    skills: "",
    methods: "",
    mcp: "",
    toolGroups: "",
    voiceCues: "",
  };
}
