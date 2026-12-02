// Splitting the system prompt into named blocks changes NOTHING about the
// prompt (060 FR-003, SC-002; design §3.4, §8 row 2).
//
//   npm run test:unit -- tests/agent/instruction-blocks-identical.test.ts
//
// This is 060's first stop-and-report gate. `composeInstructions` builds what
// BOS sends to the model on every single run; 060 splits it so a system-prompt
// provider can be handed the parts. If the split changes the composed string by
// one character, every run in the product is affected and the seam is wrong —
// stop and report rather than adjusting the expectation here.
//
// The test carries its OWN copy of today's composition rather than comparing
// composeInstructions to itself, which would be tautological once it is
// implemented as joinBlocks(composeInstructionBlocks(…)). The copy below is the
// algorithm as it stood before 060, transcribed from instructions.ts.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promises as fs } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import {
  composeInstructions,
  composeInstructionBlocks,
  joinBlocks,
  type InstructionBlocks,
} from "../../src/lib/agent/instructions";

/** Today's composition, transcribed from instructions.ts before the split.
 *  If 060 changed the prompt, this and the real one disagree. The knowledge-base
 *  block it once also appended was always empty and is gone (072). */
function composedAsItWasBefore060(b: InstructionBlocks): string {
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
  return out;
}

let env: ReturnType<typeof useTestDataDir>;
let seq = 0;

test.beforeEach(() => {
  env = useTestDataDir("instruction-blocks");
});
test.afterEach(async () => {
  await env.cleanup();
});

/** A real agent on disk, with whichever frontmatter the shape needs. */
async function agent(frontmatter: string, body: string): Promise<string> {
  const id = `blocks-agent-${++seq}`;
  const dir = path.join(env.dir, "agents", id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "AGENT.md"), `---\nname: ${id}\ndescription: fixture\n${frontmatter}\n---\n${body}\n`);
  await fs.writeFile(path.join(dir, ".capabilities-migrated"), "1");
  return id;
}

/** Every agent shape the composition branches on. */
const SHAPES: { label: string; frontmatter: string; body: string }[] = [
  { label: "plain agent, default prompt on", frontmatter: "", body: "You are a fixture." },
  { label: "default prompt off", frontmatter: "useDefaultPrompt: false", body: "You are a fixture." },
  { label: "no personality at all", frontmatter: "", body: "" },
  { label: "discovery off", frontmatter: "discovery: false", body: "You are a fixture." },
  { label: "a skills allowlist", frontmatter: "skills: [nonexistent-skill]", body: "You are a fixture." },
  { label: "an mcp allowlist", frontmatter: "mcp: [nonexistent-server]", body: "You are a fixture." },
  { label: "a stray kbs: line from before 072", frontmatter: "kbs: [nonexistent-kb]", body: "You are a fixture." },
  { label: "tools allowlist", frontmatter: "tools: [file_read]", body: "You are a fixture." },
];

test("the composed prompt is byte-identical to what it was before the split", async () => {
  for (const shape of SHAPES) {
    const id = await agent(shape.frontmatter, shape.body);
    // WARM FIRST. The first composition for a fresh data dir seeds BOS's own
    // agents, so a cold call and a warm one legitimately see different default
    // prompts — comparing them would be comparing two states, not two
    // algorithms. (Found by this test: the cold call returned the seeded
    // default where the warm one had the fixture's own personality.)
    await composeInstructions(id);

    const blocks = await composeInstructionBlocks(id);
    const actual = await composeInstructions(id);
    expect(await composeInstructions(id), `${shape.label}: not stable once warm`).toBe(actual);

    expect(actual, `${shape.label}: composeInstructions changed`).toBe(composedAsItWasBefore060(blocks));
    expect(joinBlocks(blocks), `${shape.label}: joinBlocks is not the default composition`).toBe(actual);
  }
});

test("every block is a string, empty rather than absent", async () => {
  const id = await agent("", "You are a fixture.");
  const blocks = await composeInstructionBlocks(id);

  // A provider places every block without checking which exist, so "absent"
  // must not be a second shape it has to handle.
  for (const [key, value] of Object.entries(blocks)) {
    expect(typeof value, `block ${key}`).toBe("string");
  }
  expect(Object.keys(blocks).sort()).toEqual([
    "agentPrompt",
    "dateTime",
    "defaultPrompt",
    "mcp",
    "memory",
    "methods",
    "skills",
    "toolGroups",
    // 061: the active voice engine's cue instructions — empty here (not a
    // spoken run), and present by name.
    "voiceCues",
  ]);
});

test("an agent's own personality is its own block, not welded to the default", async () => {
  // The reason the split exists: a character's prompt cannot BE the prompt
  // while BOS's default is concatenated in front of it.
  const id = await agent("", "I am Marisol, keeper of the lighthouse.");
  const blocks = await composeInstructionBlocks(id);

  expect(blocks.agentPrompt).toBe("I am Marisol, keeper of the lighthouse.");
  expect(blocks.agentPrompt).not.toContain("## Personality");
  expect(blocks.dateTime).not.toBe("");
});

test("it still refuses an empty agent id, like composeInstructions", async () => {
  await expect(composeInstructionBlocks("")).rejects.toThrow(/agentId/);
  await expect(composeInstructions("")).rejects.toThrow(/agentId/);
});
