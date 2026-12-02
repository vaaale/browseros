import "server-only";
import type { AssistantTool } from "../../tools";
import { serverTool, schema, p } from "./util";
import { listSkills, saveSkill, patchSkill, upsertSkillFile, readSkillFile, listSkillFiles, listSkillFilesIn, readSkillFileIn } from "@/lib/agent/skills/store";
import { resolveRunSkill, selectRunSkills } from "@/lib/agent/skills/run-skills";
import { touchSkill } from "@/lib/agent/skills/usage";
import { logger } from "@/lib/logging";

// Skill library tools, ported from SkillsActions.tsx: list skills, load a
// skill's full instructions, read its bundled resource files (progressive
// disclosure), write/patch its bundled files, and save new skills the
// assistant has learned.

export function skillsTools(): Record<string, AssistantTool> {
  return {
    skill_list: serverTool(
      "skill_list",
      "List available skills (id, name, description, when to use): the skill library, then the skills of every method this run works in (073). The system prompt already includes the index; use this to refresh or when it isn't present.",
      schema(),
      async (_input, ctx) => {
        const line = (s: { id: string; name: string; description: string; whenToUse?: string }, tag = "") =>
          `- ${s.id}: ${s.name} — ${s.description}${s.whenToUse ? ` (use when: ${s.whenToUse})` : ""}${tag}`;
        const out = (await listSkills()).map((s) => line(s));
        for (const m of await selectRunSkills({ agentId: ctx.agentId, conversationId: ctx.conversationId, runId: ctx.runId })) {
          for (const s of m.skills) out.push(line(s, ` [method: ${m.label}]`));
        }
        return out.length ? out.join("\n") : "No skills available.";
      },
    ),

    skill_load: serverTool(
      "skill_load",
      "Load the full instructions for a skill by name or id (the system prompt lists available skills). The returned SKILL.md may reference bundled files (references and scripts); open those with skill_read_file, and run scripts with run_command.",
      schema({ skill: p.str("Skill name or id") }, ["skill"]),
      async (input, ctx) => {
        const id = String(input.skill ?? "");
        const found = await resolveRunSkill(id, { agentId: ctx.agentId, conversationId: ctx.conversationId, runId: ctx.runId });
        if (!found) return `No skill "${id}".`;
        if ("refused" in found) return found.refused;
        const s = found.skill;
        const files = found.dir ? await listSkillFilesIn(found.dir, id) : await listSkillFiles(id);
        const filesNote = files.length > 0
          ? `\n\n---\nBundled files (read with skill_read_file):\n${files.map((f) => `- ${f}`).join("\n")}`
          : "";
        return `# ${s.name}\n${s.content}${filesNote}`;
      },
    ),

    skill_read_file: serverTool(
      "skill_read_file",
      "Read a bundled file from a skill by relative path — a reference doc or a script listed by skill_load (e.g. 'editing.md', 'scripts/thumbnail.py'). Read-only and scoped to the skill's directory.",
      schema(
        {
          skill: p.str("Skill name or id"),
          path: p.str("Relative path within the skill (e.g. 'references/foo.md' or 'scripts/bar.py')"),
        },
        ["skill", "path"],
      ),
      async (input, ctx) => {
        const id = String(input.skill ?? "");
        const rel = String(input.path ?? "");
        const found = await resolveRunSkill(id, { agentId: ctx.agentId, conversationId: ctx.conversationId, runId: ctx.runId });
        if (found && "refused" in found) return found.refused;
        if (found?.dir) return readSkillFileIn(found.dir, rel, id);
        return readSkillFile(id, rel);
      },
    ),

    skill_save: serverTool(
      "skill_save",
      "Save a reusable skill (a named, step-by-step procedure) to the library for future sessions. Create one when you discover a generally useful approach.",
      schema(
        {
          name: p.str("Skill name"),
          description: p.str("One-line summary"),
          whenToUse: p.str("When this skill applies"),
          content: p.str("Step-by-step instructions"),
        },
        ["name", "description", "content"],
      ),
      async (input) => {
        const name = String(input.name ?? "").trim();
        const content = String(input.content ?? "");
        if (!name || !content) return "Error: skill_save: name and content are required — provide both and retry.";
        const skill = await saveSkill({
          name,
          description: String(input.description ?? ""),
          content,
          whenToUse: input.whenToUse ? String(input.whenToUse) : undefined,
        });
        logger().info("skills", "skill created", { id: skill.id, name: skill.name });
        return `Saved skill "${skill.name}".`;
      },
    ),

    skill_write_file: serverTool(
      "skill_write_file",
      "Write ONE bundled file inside an existing skill, by relative path (e.g. 'references/design.md', 'scripts/check.py') — created if absent, fully REPLACED if present. This is how a skill gains or rewrites a reference document or helper script; use skill_patch for a find/replace inside a file that already says most of what you want, and skill_save for the SKILL.md instructions themselves. `scripts/` and `references/` take a flat file name; any other path is kept as given.",
      schema(
        {
          skill: p.str("Skill name or id"),
          path: p.str("Relative path within the skill (e.g. 'references/design.md' or 'scripts/check.py')"),
          content: p.str("Full new content of the file"),
        },
        ["skill", "path", "content"],
      ),
      async (input) => {
        const id = String(input.skill ?? "");
        const rel = String(input.path ?? "");
        const r = await upsertSkillFile(id, rel, String(input.content ?? ""));
        if ("error" in r) return `Error: ${r.error}`;
        await touchSkill(r.id, "patch");
        logger().info("skills", "skill file written", { id: r.id, name: r.name, path: rel });
        return `Wrote ${rel} in "${r.name}".`;
      },
    ),

    skill_patch: serverTool(
      "skill_patch",
      "Make a contained edit to an EXISTING skill — replaces the first occurrence of `find` with `replace` in its SKILL.md instructions, or, with `file`, inside one of its bundled files. Use this instead of skill_save when only part of a skill needs correcting (e.g. after the user points out a mistake in it). `find` must be an exact substring copied verbatim from the skill (load it first with skill_load, or read the bundled file with skill_read_file, if you don't already have it verbatim).",
      schema(
        {
          skill: p.str("Skill name or id"),
          find: p.str("Exact substring to replace (copy verbatim from the skill's content)"),
          replace: p.str("Replacement text"),
          file: p.str("Optional: relative path of the bundled file to edit (e.g. 'references/design.md') when the text to replace is in one rather than in SKILL.md"),
        },
        ["skill", "find", "replace"],
      ),
      async (input) => {
        const id = String(input.skill ?? "");
        const find = String(input.find ?? "");
        const replace = String(input.replace ?? "");
        const file = input.file ? String(input.file) : undefined;
        const r = await patchSkill(id, find, replace, file);
        if ("error" in r) return `Error: ${r.error}`;
        await touchSkill(r.id, "patch");
        logger().info("skills", "skill patched", { id: r.id, name: r.name });
        return `Patched "${r.name}".`;
      },
    ),
  };
}
