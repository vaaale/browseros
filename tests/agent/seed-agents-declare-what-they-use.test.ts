// Every seeded agent lists the skills and MCP servers its own prompt tells it
// to use (072 FR-013, SC-005).
//
//   npm run test:unit -- tests/agent/seed-agents-declare-what-they-use.test.ts
//
// Under the one allow-list rule an agent has nothing it does not name. Before
// it, an agent whose prompt said "use the `bos-domain` skill" worked whether
// or not its `skills:` line said so — every skill was in the prompt anyway. A
// seeded agent that relied on that would now be told to use a skill it cannot
// see. This guard reads the shipped seed, and proves it can fail by running
// the same check on a copy with one entry removed.

import { test, expect } from "@playwright/test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter, asList } from "../../src/lib/agent/subagents/markdown";

const SEED = join(__dirname, "..", "..", "seed");

interface SeedAgent { id: string; skills: string[]; mcp: string[]; methods: string[]; body: string }

function seedAgents(): SeedAgent[] {
  const dir = join(SEED, "agents");
  return readdirSync(dir)
    .filter((id) => id !== "default_agent" && existsSync(join(dir, id, "AGENT.md")))
    .map((id) => {
      const { meta, body } = parseFrontmatter(readFileSync(join(dir, id, "AGENT.md"), "utf8"));
      return { id, skills: asList(meta.skills) ?? [], mcp: asList(meta.mcp) ?? [], methods: asList(meta.methods) ?? [], body };
    });
}

function seedSkillIds(): string[] {
  return readdirSync(join(SEED, "skills"));
}

/** The built-in method packs' skills, by pack (073): such a skill is not a
 *  library skill — an agent reaches it by having the METHOD. */
function seedMethodSkills(): Map<string, string> {
  const owner = new Map<string, string>();
  const packs = join(SEED, "method-packs");
  for (const pack of readdirSync(packs)) {
    const skills = join(packs, pack, "skills");
    if (existsSync(skills)) for (const s of readdirSync(skills)) owner.set(s, pack);
  }
  return owner;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A skill id is "named" by a whole-word mention when it has a hyphen; a
 *  hyphenless id (`intent`) collides with prose, so only a back-ticked one counts. */
function mentions(body: string, id: string): boolean {
  if (id.includes("-")) return new RegExp(`(^|[^\\w-])${esc(id)}([^\\w-]|$)`).test(body);
  return body.includes("`" + id + "`");
}

function violations(agents: SeedAgent[], skillIds: string[], methodSkills = seedMethodSkills()): string[] {
  const servers = [...new Set(agents.flatMap((a) => a.mcp))];
  const out: string[] = [];
  for (const a of agents) {
    for (const s of skillIds) if (mentions(a.body, s) && !a.skills.includes(s)) out.push(`${a.id}: names skill ${s} but does not list it`);
    for (const [s, pack] of methodSkills) {
      if (mentions(a.body, s) && !a.methods.includes(pack)) out.push(`${a.id}: names method skill ${s} but does not have the method ${pack}`);
    }
    for (const m of servers) if (mentions(a.body, m) && !a.mcp.includes(m)) out.push(`${a.id}: names MCP server ${m} but does not list it`);
  }
  return out;
}

test("every seeded agent lists what its prompt names", () => {
  const found = violations(seedAgents(), seedSkillIds());
  expect(found, found.join("\n")).toEqual([]);
});

test("the guard bites: drop one named skill from a copy and it is reported", () => {
  const agents = seedAgents();
  const ids = seedSkillIds();
  const victim = agents.find((a) => a.skills.some((s) => mentions(a.body, s)));
  expect(victim, "the seed must have an agent that names one of its skills").toBeDefined();
  const named = victim!.skills.find((s) => mentions(victim!.body, s))!;
  const mutated = agents.map((a) => (a.id === victim!.id ? { ...a, skills: a.skills.filter((s) => s !== named) } : a));
  expect(violations(mutated, ids)).toContain(`${victim!.id}: names skill ${named} but does not list it`);
});
