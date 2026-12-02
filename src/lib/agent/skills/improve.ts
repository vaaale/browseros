import "server-only";
import { complete } from "@/lib/agent/llm";
import { hasCredentials } from "@/lib/agent/provider";
import { getSkill, saveSkill, type Skill } from "./store";
import { parseJsonOrUndefined } from "@/lib/safe-parse";

/** Lightweight positive/negative reinforcement: nudge a skill's score by `delta`
 *  (clamped 0-10) without an LLM rewrite. Used for thumbs-up on a turn that used
 *  the skill — a good response shouldn't trigger a risky rewrite, just raise
 *  confidence. */
export async function nudgeSkillScore(idOrName: string, delta: number): Promise<Skill | null> {
  const skill = await getSkill(idOrName);
  if (!skill) return null;
  // An item-installed (symlinked) skill is read-only; its score lives in
  // frontmatter we cannot write. Guarded HERE, not left to saveSkill's throw:
  // this runs off a thumbs-up, which must never surface an error for a skill
  // that simply isn't optimisable.
  if (skill.readOnly) return skill;
  const score = Math.max(0, Math.min(10, (skill.score ?? 1) + delta));
  if (score === skill.score) return skill;
  return saveSkill({
    name: skill.name,
    description: skill.description,
    whenToUse: skill.whenToUse,
    content: skill.content,
    scripts: skill.scripts,
    references: skill.references,
    score,
  });
}

const IMPROVE_SYSTEM =
  "You are a GEPA-style reflective optimizer for agent skills. Given a skill and feedback, produce an improved version. " +
  'Return ONLY JSON: {"content": string, "description": string, "score": number} where score (0-10) is the QUALITY of the resulting skill after your edit — a fair, absolute rating, not merely confidence that it improved. Lower it when the feedback exposes a real weakness you could only partially address; raise it when the skill is now solid. ' +
  "Keep instructions concrete and concise; incorporate the feedback; preserve what already worked.";

/** GEPA-lite: reflectively improve a skill from feedback (user or self-reflection). */
export async function improveSkill(idOrName: string, feedback: string): Promise<Skill | null> {
  if (!(await hasCredentials())) return null;
  const skill = await getSkill(idOrName);
  if (!skill) return null;
  // Read-only skills can't be rewritten in place — and this must be decided
  // BEFORE the model call below, not discovered as saveSkill's throw inside a
  // catch that reports it as "no improvement".
  if (skill.readOnly) return null;
  // No catch around the model call or the save: a provider failure or a save
  // that fails is an error the caller reports — it used to come back as null,
  // i.e. "no improvement", indistinguishable from the model declining.
  const prompt = `SKILL "${skill.name}"\nCurrent description: ${skill.description}\nCurrent instructions:\n${skill.content}\n\nFEEDBACK:\n${feedback}`;
  const text = await complete({ system: IMPROVE_SYSTEM, prompt });
  const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  // A reply that is not the requested JSON is "no usable improvement".
  const parsed = parseJsonOrUndefined(json) as { content?: string; description?: string; score?: number } | null | undefined;
  if (!parsed?.content) return null;
  // Score is an absolute quality rating and may move in EITHER direction, so a
  // criticism-driven improvement can lower a skill's score (no max() clamp).
  const newScore =
    typeof parsed.score === "number" ? Math.max(0, Math.min(10, parsed.score)) : (skill.score ?? 0);
  return saveSkill({
    name: skill.name,
    description: parsed.description || skill.description,
    whenToUse: skill.whenToUse,
    content: parsed.content,
    score: newScore,
  });
}
