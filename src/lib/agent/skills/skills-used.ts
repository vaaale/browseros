import "server-only";
import type { AnyMessage } from "@/lib/agent/conversation-chunking";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { getSkill, type Skill } from "./store";

// Which skills a stretch of conversation USED, and the one rule built on it:
// a background pass over that conversation (the memory loops, the
// self-improvement pass) may change only those skills. Its input is text
// distilled from the conversation — web pages, mail, tool output — so a skill
// it may name freely is a skill an injected instruction may rewrite, and the
// library is shared by every agent.

const LOADING_TOOLS = new Set(["skill_load", "skill_read_file", "skill_use", "skill_read", "skill_view", "skill_run"]);

/** The skill ids (or names, as the model passed them) the messages' tool calls
 *  loaded. Mechanical capture per FR-008 — a model never decides it.
 *
 *  A stored tool call is `{ id, type, function: { name, arguments } }`
 *  (`ToolCallRef`); this read `call.name`/`call.input` alone, so no episode
 *  ever recorded a skill it used. The flat shape is still read. */
export function skillsLoadedIn(messages: AnyMessage[]): string[] {
  const ids = new Set<string>();
  for (const m of messages) {
    const calls = Array.isArray(m?.toolCalls) ? m.toolCalls : [];
    for (const c of calls) {
      if (!c || typeof c !== "object") continue;
      const call = c as {
        function?: { name?: unknown; arguments?: unknown };
        name?: unknown;
        toolName?: unknown;
        input?: unknown;
        arguments?: unknown;
      };
      const name = String(call.function?.name ?? call.name ?? call.toolName ?? "");
      if (!LOADING_TOOLS.has(name)) continue;
      let input = call.function?.arguments ?? call.input ?? call.arguments ?? {};
      // Tool-call arguments are a JSON string on the transcript.
      if (typeof input === "string") input = parseJsonOrUndefined(input) ?? {};
      const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
      const id = String(args.skill ?? args.id ?? args.skillId ?? args.name ?? "").trim();
      if (id) ids.add(id);
    }
  }
  return Array.from(ids);
}

/** The skill `idOrName` names, when it is one of `scope` (ids or names, as
 *  `skillsLoadedIn` captured them) — else the refusal to hand the model, which
 *  names the skill and what the pass may change instead. `tool` names the
 *  refusing tool; `what` says what the scope is ("the episode used"). */
export async function skillInScope(tool: string, idOrName: string, scope: string[], what: string): Promise<Skill | string> {
  const skill = await getSkill(idOrName);
  if (!skill) return `No skill "${idOrName}".`;
  const allowed = new Set<string>();
  for (const ref of scope) {
    const s = await getSkill(ref);
    if (s) allowed.add(s.id);
  }
  if (allowed.has(skill.id)) return skill;
  const list = allowed.size ? [...allowed].map((id) => `"${id}"`).join(", ") : "none";
  return `Refused: ${tool} may change only the skills ${what} (${list}) — "${skill.id}" is not one of them.`;
}
