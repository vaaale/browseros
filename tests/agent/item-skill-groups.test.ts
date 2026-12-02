// An item's skills are one group (073 US5, FR-011, FR-012).
//
//   npm run test:unit -- tests/agent/item-skill-groups.test.ts
//
// Under the one allow-list rule (072) an agent has only the skills it names,
// and an installed item's skills could only be named one by one — and an item
// that later ships another one would not reach agents that "had" the item.
// The entry `item:<id>` names the item: every library skill linked from it, now
// and after its updates. Read through the one allow-list reader.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { createSubAgent, setAgentCapabilities } from "../../src/lib/agent/subagents/store";
import { composeInstructionBlocks } from "../../src/lib/agent/instructions";
import { agentsView } from "../../src/lib/agent/subagents/settings-view";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("item-skill-groups");
  // An installed item `kb-item` (its link at data/system/kb-item) with two skills,
  // linked into the library the way the bundled-asset seeder links them.
  const item = join(env.dir, "item-src", "kb-item");
  for (const id of ["kb-lookup", "kb-ingest"]) {
    mkdirSync(join(item, "skills", id), { recursive: true });
    writeFileSync(join(item, "skills", id, "SKILL.md"), `---\nname: ${id}\ndescription: item skill ${id}\n---\nDo ${id}.\n`);
  }
  mkdirSync(join(env.dir, "system"), { recursive: true });
  symlinkSync(item, join(env.dir, "system", "kb-item"));
  mkdirSync(join(env.dir, "skills"), { recursive: true });
  for (const id of ["kb-lookup", "kb-ingest"]) symlinkSync(join("..", "system", "kb-item", "skills", id), join(env.dir, "skills", id));
  mkdirSync(join(env.dir, "skills", "own-skill"), { recursive: true });
  writeFileSync(join(env.dir, "skills", "own-skill", "SKILL.md"), "---\nname: own-skill\ndescription: mine\n---\nMine.\n");
});
test.afterEach(async () => {
  await env.cleanup();
});

test("skills: [item:kb-item] indexes every skill of that item and no other", async () => {
  const { id } = await createSubAgent({ name: `Groups ${process.pid}`, description: "fixture", systemPrompt: "fixture" });
  await setAgentCapabilities(id, { skills: ["item:kb-item"] });
  const block = (await composeInstructionBlocks(id)).skills;
  expect(block).toContain("kb-lookup");
  expect(block).toContain("kb-ingest");
  expect(block).not.toContain("own-skill");
});

test("Settings' catalog says which item a skill comes from", async () => {
  const view = await agentsView({ all: true });
  const lookup = view.catalog.skills.find((s) => s.id === "kb-lookup") as { sourceItemId?: string } | undefined;
  expect(lookup?.sourceItemId).toBe("kb-item");
  const own = view.catalog.skills.find((s) => s.id === "own-skill") as { sourceItemId?: string } | undefined;
  expect(own?.sourceItemId).toBeUndefined();
});
