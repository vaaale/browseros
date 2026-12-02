// The knowledge-base agent capability is gone (072 US5, FR-011, FR-014, FR-015).
//
//   npm run test:unit -- tests/agent/knowledge-bases-removed.test.ts
//
// `kb-catalog.ts` read the KB list of the `knowledge-base` item — not
// installed, so `listKnowledgeBases()` was always `[]` and every prompt's
// "## Knowledge bases" block always empty; its Settings picker was already
// gone. It still took part in every prompt composition and every delegation.
// An AGENT.md written while it existed may still say `kbs:`: that loads as if
// absent and is not written back.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { getAgent, setAgentCapabilities } from "../../src/lib/agent/subagents/store";
import { INSTRUCTION_BLOCK_NAMES, composeInstructionBlocks } from "../../src/lib/agent/instructions";
import { agentsView } from "../../src/lib/agent/subagents/settings-view";
import { PERMISSION_FIELDS } from "../../src/lib/agent/agent-permissions";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("knowledge-bases-removed");
});
test.afterEach(async () => {
  await env.cleanup();
});

test("no prompt block and no permission field for knowledge bases", async () => {
  expect(INSTRUCTION_BLOCK_NAMES as readonly string[]).not.toContain("knowledgeBases");
  expect(PERMISSION_FIELDS as readonly string[]).not.toContain("kbs");
});

test("an AGENT.md that still says kbs: loads, and a save does not write it back", async () => {
  const dir = join(env.dir, "agents", "old-kb");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "AGENT.md"), "---\nname: Old KB\ndescription: from before\ntools: [file_read]\nkbs: [handbook]\n---\nAnswers from the handbook.\n");
  const loaded = await getAgent("old-kb");
  expect(loaded?.name).toBe("Old KB");
  expect(Object.keys(await composeInstructionBlocks("old-kb"))).not.toContain("knowledgeBases");
  await setAgentCapabilities("old-kb", { tools: ["file_read", "file_list"] });
  expect(readFileSync(join(dir, "AGENT.md"), "utf8")).not.toMatch(/^kbs:/m);
});

test("Settings → Agents' catalog offers no knowledge bases", async () => {
  const view = await agentsView({ all: true });
  expect(Object.keys(view.catalog)).not.toContain("kbs");
  for (const a of view.agents) expect(Object.keys(a)).not.toContain("kbs");
});
