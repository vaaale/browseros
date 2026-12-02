import type { Agent } from "./types";

// An EPHEMERAL agent from the spec a caller sends the delegate route (the
// Workflows service's ephemeral node: name, systemPrompt, tools, deferredTools,
// skills, type). Every declared field reaches the agent — a declared skill or
// deferred tool that is silently dropped is an agent that cannot do what its
// step says (Workflows FR-034; the route once kept only `tools`).

/** The tools a skill is used with: read its instructions, open its files. */
const SKILL_TOOLS = ["skill_load", "skill_read_file"];

const list = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map(String) : undefined);

/** The agent the spec describes, or undefined when it is not a spec (no name
 *  or no system prompt). Declaring skills grants the tools to use them, when
 *  the tool list is explicit (an empty list already means every tool). */
export function ephemeralAgentFrom(spec: unknown): Agent | undefined {
  if (!spec || typeof spec !== "object") return undefined;
  const e = spec as Record<string, unknown>;
  if (!e.name || !e.systemPrompt) return undefined;
  const skills = list(e.skills)?.filter(Boolean);
  let tools = list(e.tools);
  if (skills?.length && tools?.length) tools = [...tools, ...SKILL_TOOLS.filter((t) => !tools!.includes(t))];
  const deferredTools = list(e.deferredTools);
  return {
    id: String(e.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "ephemeral",
    name: String(e.name),
    description: String(e.description ?? ""),
    type: e.type === "claude" ? "claude" : "local",
    systemPrompt: String(e.systemPrompt),
    ...(tools ? { tools } : {}),
    ...(deferredTools ? { deferredTools } : {}),
    ...(skills?.length ? { skills } : {}),
    ...(e.subagentType ? { subagentType: String(e.subagentType) } : {}),
    ephemeral: true,
  };
}
