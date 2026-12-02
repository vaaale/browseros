// skill_read_file reports a failure in the SKILL's terms — the skill and the
// relative path the agent asked for — never the host path behind them.
//
// A workflow step's agent asked for a reference its skill does not bundle and
// got Node's error back: `ENOENT: no such file or directory, open
// '/home/…/data/skills/<id>/references/x.md'`. It then took that absolute host
// path to file_read, which only sees the VFS, and the step stalled on a path no
// tool of its could reach. The skill directory is an implementation detail of
// the skill store; the agent addresses a skill by id and relative path only.
//
//   npm run test:unit -- tests/agent/skill-read-file-errors.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { skillsTools } from "../../src/lib/assistant/tools/server/skills";
import type { ToolContext } from "../../src/lib/assistant/tools";

const SKILL_ID = "demo-read-skill";

function fakeCtx(): ToolContext {
  return {
    signal: new AbortController().signal,
    conversationId: "test-conversation",
    agentId: "test-agent",
    onEvent: () => {},
    elicit: async () => "",
    delegationDepth: 0,
    runId: "test-run",
  };
}

async function call(name: string, input: Record<string, unknown>): Promise<string> {
  const tool = skillsTools()[name];
  if (!tool?.execute) throw new Error(`${name} is not a registered server tool`);
  return String(await tool.execute(input, fakeCtx()));
}

test("a reference the skill does not bundle is reported by skill and relative path, not host path", async () => {
  const { dir, cleanup } = useTestDataDir("skill-read-file-errors");
  try {
    const skillDir = join(dir, "skills", SKILL_ID);
    mkdirSync(join(skillDir, "references"), { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), `---\nname: ${SKILL_ID}\ndescription: d\n---\n\nRead references/real.md.\n`);
    writeFileSync(join(skillDir, "references", "real.md"), "real\n");

    for (const path of ["references/missing.md", "references"]) {
      const out = await call("skill_read_file", { skill: SKILL_ID, path });
      expect(out, path).toMatch(/^Error: skill_read_file: /);
      expect(out, path).not.toContain(dir);
      expect(out, path).toContain(path);
      expect(out, path).toContain(SKILL_ID);
    }
  } finally {
    await cleanup();
  }
});
