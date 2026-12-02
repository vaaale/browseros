import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { orAbsent } from "@/os/path-exists";
import { logger } from "@/lib/logging";
import { methodContentRoots } from "@/lib/specs/method/releases";
import { readJsonFile } from "@/os/json-file";
import { readSkillAt, type Skill } from "./store";

// A method's skills, read IN PLACE (073 FR-001): `<root>/skills/<id>/` for each
// of the method's content roots — its active upstream release first, then its
// pack (074 FR-006), so a release replaces the pack's upstream skills while the
// pack's own adapter skills still resolve. Never linked or copied into the
// skill library: a method's skills are not library skills, and reach a run
// through `run-skills.ts`. A fork of a pack reads its source pack's roots.

/** The directories a method's skills live in, first match wins. */
export async function methodSkillRoots(methodId: string): Promise<string[]> {
  return (await methodContentRoots(methodId)).map((r) => path.join(r, "skills"));
}

/** The skills of modules NOT selected (075 FR-005): a content root's
 *  `upstream.json` says which module brought which skill (074). `core`, and a
 *  skill no module claims (the pack's own, `bmad-driver`), are always in. */
async function unselectedModuleSkills(methodId: string): Promise<Set<string>> {
  const { getMethod, methodReleasePack } = await import("@/lib/specs/method/registry");
  const descriptor = getMethod(methodReleasePack(methodId));
  const out = new Set<string>();
  if (!descriptor?.modules?.length) return out;
  const { selectedModules } = await import("@/lib/specs/method/modules");
  const selected = new Set(["core", ...(await selectedModules(descriptor))]);
  for (const root of await methodContentRoots(methodId)) {
    const file = path.join(root, "upstream.json");
    const up = (await readJsonFile(file, `release manifest ${file}`)) as { modules?: Record<string, { skills?: unknown }> } | undefined;
    for (const [code, m] of Object.entries(up?.modules ?? {})) {
      if (selected.has(code) || !Array.isArray(m?.skills)) continue;
      for (const id of m.skills) if (typeof id === "string") out.add(id);
    }
  }
  return out;
}

/** Every skill the method has — of its selected modules — without bundled
 *  assets, one per id, from the first root that has it. */
export async function listMethodSkills(methodId: string): Promise<Skill[]> {
  const excluded = await unselectedModuleSkills(methodId);
  const seen = new Set<string>(excluded);
  const out: Skill[] = [];
  for (const root of await methodSkillRoots(methodId)) {
    const names = (await orAbsent(fs.readdir(root))) ?? [];
    for (const name of names.sort()) {
      if (name.startsWith(".") || seen.has(name)) continue;
      try {
        const skill = await readSkillAt(path.join(root, name), name, false);
        if (skill) {
          seen.add(name);
          out.push(skill);
        }
      } catch (err) {
        // Containment, as the library's own reader: one unreadable skill must
        // not take the method — and every prompt it reaches — down with it.
        logger().warn("skills", `method "${methodId}" skill "${name}" could not be read; it is left out`, { error: (err as Error).message });
      }
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** The method's skill named by id (or by name), with its directory. */
export async function methodSkill(methodId: string, idOrName: string, withAssets = true): Promise<{ skill: Skill; dir: string } | undefined> {
  const roots = await methodSkillRoots(methodId);
  const key = idOrName.trim().replace(/^skills?:\s*/i, "");
  if ((await unselectedModuleSkills(methodId)).has(key)) return undefined;
  if (key && !key.includes("/") && !key.includes("\\") && key !== "." && key !== "..") {
    for (const root of roots) {
      const dir = path.join(root, key);
      const direct = await readSkillAt(dir, key, withAssets);
      if (direct) return { skill: direct, dir };
    }
  }
  const lower = key.toLowerCase();
  const hit = (await listMethodSkills(methodId)).find((s) => s.id.toLowerCase() === lower || s.name.toLowerCase() === lower);
  if (!hit) return undefined;
  for (const root of roots) {
    const dir = path.join(root, hit.id);
    const skill = await readSkillAt(dir, hit.id, withAssets);
    if (skill) return { skill, dir };
  }
  return undefined;
}

/** The directory a method's skill `id` is read from, or undefined. */
export async function methodSkillDir(methodId: string, id: string): Promise<string | undefined> {
  for (const root of await methodSkillRoots(methodId)) {
    const dir = path.join(root, id);
    if (await readSkillAt(dir, id, false)) return dir;
  }
  return undefined;
}
